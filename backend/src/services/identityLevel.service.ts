// Frente 3 · Transiciones controladas de `identity_level` (0, 1, 2).
// - Nivel 0: registro sin verificar. No cobra (límite 0) y sin crédito.
// - Nivel 1: DNI validado en RENIEC + OCR del documento + selfie con anti-spoof pasivo + consentimiento Ley 29733.
// - Nivel 2: Didit con prueba de vida aprobada + RUC validado + titularidad de cuenta de abono.
import { db } from '../db/client.js';

export interface Level1Evidence {
  reniecValidated: boolean;
  ocrValidated: boolean;
  selfieAntiSpoofPassed: boolean;
  ley29733Consent: boolean;
}

/**
 * Promueve a Nivel 1 únicamente si las 4 evidencias requeridas se cumplieron.
 * Nunca degrada a un comercio que ya alcanzó Nivel 2.
 */
export async function promoteMerchantToLevel1IfEligible(
  merchantId: string,
  evidence: Level1Evidence
): Promise<{ promoted: boolean; identity_level: number }> {
  const row = (await db
    .prepare('SELECT identity_level FROM public.merchant_profiles WHERE id = ?')
    .get(merchantId)) as { identity_level?: number } | undefined;
  const current = Number(row?.identity_level ?? 0);
  if (current >= 1) return { promoted: false, identity_level: current };

  const eligible =
    evidence.reniecValidated &&
    evidence.ocrValidated &&
    evidence.selfieAntiSpoofPassed &&
    evidence.ley29733Consent;

  if (!eligible) return { promoted: false, identity_level: current };

  await db
    .prepare('UPDATE public.merchant_profiles SET identity_level = GREATEST(identity_level, 1), updated_at = utc_now_text() WHERE id = ?')
    .run(merchantId);
  return { promoted: true, identity_level: 1 };
}

/**
 * Evalúa si el comercio cumple los 3 requisitos del Nivel 2:
 *   1. Didit con prueba de vida aprobada (kyc_status = 'APPROVED')
 *   2. RUC validado (ruc_verified = TRUE)
 *   3. Titularidad de la cuenta de abono verificada (settlement_cci o settlement_account_masked)
 * Si cumple los 3, promueve `identity_level` a 2. Si solo tiene Didit aprobado, garantiza al menos Nivel 1.
 */
export async function syncMerchantIdentityLevel2(merchantId: string): Promise<number> {
  const row = (await db
    .prepare(
      `SELECT identity_level, kyc_status, ruc_verified, settlement_cci, settlement_account_masked
       FROM public.merchant_profiles WHERE id = ?`
    )
    .get(merchantId)) as
    | {
        identity_level?: number;
        kyc_status?: string | null;
        ruc_verified?: boolean | null;
        settlement_cci?: string | null;
        settlement_account_masked?: string | null;
      }
    | undefined;
  if (!row) return 0;

  const current = Number(row.identity_level ?? 0);
  const diditApproved = String(row.kyc_status || '').toUpperCase() === 'APPROVED';
  const rucValidated = row.ruc_verified === true;
  const hasSettlementAccount = Boolean(row.settlement_cci || row.settlement_account_masked);

  let target = current;
  if (diditApproved && rucValidated && hasSettlementAccount) {
    target = 2;
  } else if (diditApproved) {
    target = Math.max(current, 1);
  }

  if (target > current) {
    await db
      .prepare('UPDATE public.merchant_profiles SET identity_level = ?, updated_at = utc_now_text() WHERE id = ?')
      .run(target, merchantId);
  }
  return target;
}

export async function syncProviderIdentityLevel(providerId: string): Promise<number> {
  const row = (await db
    .prepare('SELECT identity_level, kyc_status, ruc FROM public.provider_profiles WHERE id = ?')
    .get(providerId)) as { identity_level?: number; kyc_status?: string | null; ruc?: string | null } | undefined;
  if (!row) return 0;
  const current = Number(row.identity_level ?? 0);
  const approved = String(row.kyc_status || '').toUpperCase() === 'APPROVED';
  let target = current;
  if (approved && row.ruc) target = 2;
  else if (approved) target = Math.max(current, 1);
  if (target > current) {
    await db
      .prepare('UPDATE public.provider_profiles SET identity_level = ?, updated_at = utc_now_text() WHERE id = ?')
      .run(target, providerId);
  }
  return target;
}
