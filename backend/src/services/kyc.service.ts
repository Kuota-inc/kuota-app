// KYC del comercio con Didit: crea la sesión de verificación, recibe la decisión
// y asigna el nivel de identidad (`identity_level`: 0, 1 o 2). Nunca guarda imágenes.
//
// Niveles (ver security/limits.ts y docs/IDENTIDAD-NIVELES.md):
//   Nivel 0 (UNVERIFIED) → registro sin verificar (límite 0, sin crédito)
//   Nivel 1 (BASIC)      → DNI validado en RENIEC + OCR + selfie anti-spoof pasivo + consentimiento Ley 29733
//   Nivel 2 (EXTENDED)   → Didit con prueba de vida aprobada + RUC validado + cuenta de abono titular
import { db } from '../db/database.js';
import { didit, diditEnabled, type DiditCheck, type DiditDecision } from '../integrations/didit.js';
import { checkAndLogDiditSession } from '../security/diditGuard.js';
import { applySecondOpinionToKycOutcome, getLatestFaceVerificationForKyc } from './faceMatch.service.js';

/**
 * Recalcula y sincroniza `identity_level` de un comercio según los requisitos de Nivel 2:
 * Didit aprobado (`kyc_status = 'APPROVED'`) + RUC validado (`ruc_verified = TRUE`) + cuenta de abono registrada.
 * Si Didit está aprobado pero aún faltan RUC o cuenta de abono, garantiza al menos Nivel 1.
 */
export async function syncMerchantIdentityLevel(merchantId: string): Promise<0 | 1 | 2> {
  const row = await db.get<{
    kyc_status: string | null;
    ruc_verified: boolean | null;
    settlement_account_masked: string | null;
    identity_level: number | null;
  }>(
    'SELECT kyc_status, ruc_verified, settlement_account_masked, identity_level FROM merchant_profiles WHERE id = ?',
    merchantId
  );
  if (!row) return 0;
  const approved = String(row.kyc_status || '').toUpperCase() === 'APPROVED';
  const hasRuc = row.ruc_verified === true;
  const hasSettlement = Boolean(row.settlement_account_masked && row.settlement_account_masked.trim().length > 0);
  const current = Number(row.identity_level ?? 0);
  const next: 0 | 1 | 2 =
    approved && hasRuc && hasSettlement
      ? 2
      : approved
        ? (Math.max(current, 1) >= 2 ? 2 : 1)
        : current >= 2
          ? 2
          : current === 1
            ? 1
            : 0;
  if (next !== current) {
    await db.run('UPDATE merchant_profiles SET identity_level = ?, updated_at = utc_now_text() WHERE id = ?', next, merchantId);
  }
  return next;
}

export type KycOutcome = 'APPROVED' | 'REJECTED' | 'IN_REVIEW' | 'IN_PROGRESS';

interface KycRow {
  id: string;
  session_id: string;
  public_id: string;
  status: string;
  provider: string;
  provider_session_id: string | null;
  verification_url: string | null;
  decision_status: string | null;
  decision_reason: string | null;
  decision_summary_json: string | null;
}

export const getKycByPublicId = (publicId: string) =>
  db.get<KycRow>('SELECT * FROM kyc_requests WHERE public_id = ?', publicId);

/** Inicia (o reanuda) la verificación en Didit. Devuelve la URL a la que va el usuario. */
export async function startVerification(publicId: string) {
  const kyc = await getKycByPublicId(publicId);
  if (!kyc) return null;
  if (kyc.status === 'APPROVED') {
    throw new Error('KYC_ALREADY_APPROVED');
  }
  if (!diditEnabled()) return { provider: 'DEMO' as const, url: null, status: kyc.status };
  if (kyc.provider_session_id && kyc.verification_url && kyc.status === 'IN_PROGRESS') {
    return { provider: 'DIDIT' as const, url: kyc.verification_url, status: kyc.status };
  }
  const merchant = await db.get<{ id: string; dni: string | null; full_name: string | null }>('SELECT id, dni, full_name FROM merchant_profiles WHERE session_id = ?', kyc.session_id);
  // Proveedor: el documento esperado es el del representante legal (DNI o carnet de extranjería).
  const rep = merchant
    ? undefined
    : await db.get<{ id: string; legal_rep_dni: string | null }>('SELECT id, legal_rep_dni FROM provider_profiles WHERE session_id = ?', kyc.session_id);
  const expectedNumber = merchant?.dni ?? rep?.legal_rep_dni ?? null;
  // P0-8: tope de gasto en Didit antes de crear la sesión.
  await checkAndLogDiditSession(merchant?.id ?? rep?.id ?? kyc.session_id, 'KYC');
  const session = await didit.createSession({
    vendor_data: publicId,
    callback: process.env.DIDIT_CALLBACK_URL || undefined,
    language: 'es',
    // Didit compara lo leído del documento con lo declarado.
    expected_details: { id_country: 'PER', ...(expectedNumber ? { identification_number: expectedNumber } : {}) }
  });
  await db.run(
    "UPDATE kyc_requests SET provider = 'DIDIT', provider_session_id = ?, verification_url = ?, status = 'IN_PROGRESS', updated_at = utc_now_text() WHERE id = ?",
    session.session_id,
    session.url,
    kyc.id
  );
  return { provider: 'DIDIT' as const, url: session.url, status: 'IN_PROGRESS' };
}

const first = (list: DiditCheck[] | undefined) => (Array.isArray(list) && list.length ? list[0] : undefined);
const norm = (s: unknown) => String(s ?? '').trim().toUpperCase();

function outcomeOf(status: string): KycOutcome {
  switch (norm(status)) {
    case 'APPROVED':
      return 'APPROVED';
    case 'DECLINED':
    case 'EXPIRED':
    case 'ABANDONED':
    case 'KYC EXPIRED':
      return 'REJECTED';
    case 'IN REVIEW':
      return 'IN_REVIEW';
    default:
      return 'IN_PROGRESS';
  }
}

/**
 * Aplica la decisión de Didit. Aunque Didit apruebe, si el número del documento
 * no coincide con el DNI declarado en el onboarding, se rechaza (suplantación).
 */
export async function applyDecision(sessionId: string, status: string, decision: Partial<DiditDecision> | null) {
  const kyc = await db.get<KycRow>('SELECT * FROM kyc_requests WHERE provider_session_id = ?', sessionId);
  if (!kyc) return null;
  // P0-09: No degradar un KYC ya aprobado por webhooks fuera de orden.
  if (kyc.status === 'APPROVED') {
    return { publicId: kyc.public_id, outcome: 'APPROVED' as KycOutcome, reason: kyc.decision_reason };
  }
  const merchant = await db.get<{ id: string; dni: string | null }>('SELECT id, dni FROM merchant_profiles WHERE session_id = ?', kyc.session_id);
  // Proveedor: el documento esperado es el del representante legal.
  const provider = merchant
    ? undefined
    : await db.get<{ id: string; legal_rep_dni: string | null }>('SELECT id, legal_rep_dni FROM provider_profiles WHERE session_id = ?', kyc.session_id);
  // DNI o carnet de extranjería: se comparan en mayúsculas y solo letras y dígitos (un CE puede tener letras).
  const normDoc = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  const expectedDoc = normDoc(merchant?.dni ?? provider?.legal_rep_dni ?? '');

  let outcome = outcomeOf(status);
  let reason: string | null = outcome === 'REJECTED' ? `DIDIT_${norm(status).replace(/\s+/g, '_')}` : null;
  const doc = first(decision?.id_verifications);
  // En el DNI el número personal y el del documento coinciden; en el carnet de extranjería Didit puede
  // devolver el número del carnet en document_number. Vale cualquiera de los dos.
  const readNumbers = [normDoc(doc?.personal_number), normDoc(doc?.document_number)].filter(Boolean);
  const docNumber = readNumbers[0] ?? '';
  const numberMatches = expectedDoc ? readNumbers.includes(expectedDoc) : null;
  if (outcome === 'APPROVED' && expectedDoc && readNumbers.length && !numberMatches) {
    outcome = 'REJECTED';
    reason = 'DNI_MISMATCH';
  }
  if (outcome === 'APPROVED' && !docNumber) {
    outcome = 'IN_REVIEW';
    reason = 'DOCUMENT_NUMBER_MISSING';
  }

  // Segunda opinión facial (DeepFace): nunca reemplaza a Didit, nunca aprueba sola,
  // nunca degrada un KYC ya APPROVED (ya protegido arriba por P0-09) y nunca bloquea si falla.
  const faceSecondOpinion = await getLatestFaceVerificationForKyc(kyc.id, kyc.session_id);
  const adjusted = applySecondOpinionToKycOutcome(outcome, reason, faceSecondOpinion);
  outcome = adjusted.outcome;
  reason = adjusted.reason;

  // Solo el resumen: estados y puntajes, sin imágenes ni datos biométricos.
  const summary: Record<string, unknown> = {
    provider_status: status,
    document: doc ? { status: doc.status, number_matches: numberMatches, document_type: doc.document_type ?? null } : null,
    liveness: first(decision?.liveness_checks) ? { status: first(decision?.liveness_checks)!.status, score: first(decision?.liveness_checks)!.score ?? null } : null,
    face_match: first(decision?.face_matches) ? { status: first(decision?.face_matches)!.status, score: first(decision?.face_matches)!.score ?? null } : null,
    ...(faceSecondOpinion ? { face_second_opinion: faceSecondOpinion } : {})
  };

  await db.tx(async () => {
    await db.run(
      `UPDATE kyc_requests SET status = ?, decision_status = ?, decision_reason = ?, decision_summary_json = ?,
         progress_pct = ?, verified_at = CASE WHEN ? IN ('APPROVED', 'REJECTED') THEN utc_now_text() ELSE verified_at END,
         updated_at = utc_now_text() WHERE id = ?`,
      outcome,
      status,
      reason,
      JSON.stringify(summary),
      outcome === 'IN_PROGRESS' ? 50 : 100,
      outcome,
      kyc.id
    );
    if (merchant) {
      await db.run(
        `UPDATE merchant_profiles
         SET kyc_status = ?,
             identity_level = CASE
               WHEN ? = 'APPROVED' AND ruc_verified = TRUE AND settlement_account_masked IS NOT NULL THEN 2
               WHEN ? = 'APPROVED' THEN GREATEST(identity_level, 1)
               ELSE identity_level
             END,
             updated_at = utc_now_text()
         WHERE id = ?`,
        outcome,
        outcome,
        outcome,
        merchant.id
      );
    }
    if (provider) {
      await db.run(
        `UPDATE provider_profiles
         SET kyc_status = ?,
             identity_level = CASE
               WHEN ? = 'APPROVED' THEN 2
               ELSE identity_level
             END,
             updated_at = utc_now_text()
         WHERE id = ?`,
        outcome,
        outcome,
        provider.id
      );
    }
  });
  return { publicId: kyc.public_id, outcome, reason };
}

/** Estado actual para la app (consulta Didit si el webhook aún no llegó). */
export async function refreshFromProvider(kyc: KycRow) {
  if (kyc.provider !== 'DIDIT' || !kyc.provider_session_id || kyc.status !== 'IN_PROGRESS' || !diditEnabled()) return kyc;
  try {
    const d = await didit.getDecision(kyc.provider_session_id);
    if (outcomeOf(d.status) !== 'IN_PROGRESS') await applyDecision(kyc.provider_session_id, d.status, d);
  } catch {
    /* sin conexión con Didit: se queda con el último estado conocido */
  }
  return (await getKycByPublicId(kyc.public_id))!;
}
