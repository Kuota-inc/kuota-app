// Orquestador de verificación facial KYC (segunda opinión 1:1 con DeepFace en servicio aparte).
// Reglas no negociables:
// - Nunca persiste imágenes ni recortes ni embeddings (procesamiento en RAM y descarte inmediato).
// - Separa la distancia recibida de la política de 3 bandas (MATCH / GRAY_ZONE / NO_MATCH).
// - En modo shadow registra evidencia y jamás altera el veredicto de Didit.
// - En modo enforce puede escalar un APPROVED de Didit a IN_REVIEW, nunca aprobar sola ni degradar
//   un KYC ya APPROVED (P0-09), ni bloquear el KYC si el servicio falla (FACE_UNAVAILABLE).
import { db } from '../db/database.js';
import {
  callFaceVisionVerify,
  faceMatchEnabled,
  faceMatchMode,
  faceVisionConfigured,
  FaceVisionError,
  type FaceAntiSpoofSignal,
  type FaceBox,
  type FaceDecision,
  type FaceMatchMode,
  type FaceReferenceType
} from '../integrations/faceVision.js';
import { audit } from '../security/audit.js';
import { randomId, sha256Hex } from '../security/crypto.js';
import { checkAndLogFaceVerification } from '../security/faceGuard.js';
import { decodeBase64Image } from './dniOcr.service.js';

export interface FaceVerificationRecord {
  id: string;
  session_id: string | null;
  kyc_request_id: string | null;
  merchant_id: string | null;
  reference_type: FaceReferenceType;
  mode: FaceMatchMode;
  decision: FaceDecision;
  distance: number | null;
  threshold_auto: number;
  threshold_reject: number;
  model: string;
  detector: string;
  metric: string;
  service_version: string;
  anti_spoof: FaceAntiSpoofSignal | null;
  faces: { document: FaceBox | null; selfie: FaceBox | null } | null;
  elapsed_ms: number | null;
  error_code: string | null;
  created_at: string;
}

export interface FaceSecondOpinionSummary {
  verification_id: string;
  mode: FaceMatchMode;
  decision: FaceDecision;
  distance: number | null;
  threshold_auto: number;
  threshold_reject: number;
  model: string;
  detector: string;
  metric: string;
  service_version: string;
  anti_spoof: FaceAntiSpoofSignal | null;
  error_code: string | null;
  evaluated_at: string;
}

export function configuredThresholds(): { thresholdAuto: number; thresholdReject: number; model: string; detector: string } {
  const model = (process.env.FACE_MATCH_MODEL || 'Facenet512').trim() || 'Facenet512';
  const detector = (process.env.FACE_MATCH_DETECTOR || 'yunet').trim().toLowerCase() || 'yunet';
  const rawAuto = Number(process.env.FACE_AUTO_THRESHOLD ?? 0.30);
  const rawReject = Number(process.env.FACE_REJECT_THRESHOLD ?? 0.45);
  const thresholdAuto = Number.isFinite(rawAuto) && rawAuto > 0 && rawAuto < 2 ? rawAuto : 0.30;
  const thresholdReject = Number.isFinite(rawReject) && rawReject > thresholdAuto && rawReject <= 2 ? rawReject : Number((thresholdAuto + 0.15).toFixed(4));
  return { thresholdAuto, thresholdReject, model, detector };
}

/** Política explícita de tres bandas en backend (desacoplada del valor numérico de distancia). */
export function classifyFacePolicy(
  rawDecision: FaceDecision,
  distance: number | null,
  thresholdAuto: number,
  thresholdReject: number
): FaceDecision {
  if (rawDecision === 'NO_FACE' || rawDecision === 'MULTIPLE_FACES' || rawDecision === 'INCONCLUSIVE' || rawDecision === 'FACE_UNAVAILABLE') {
    return rawDecision;
  }
  if (distance === null || !Number.isFinite(distance) || distance < 0) {
    return 'INCONCLUSIVE';
  }
  if (distance <= thresholdAuto) return 'MATCH';
  if (distance >= thresholdReject) return 'NO_MATCH';
  return 'GRAY_ZONE';
}

export async function evaluateFaceMatch(input: {
  sessionId?: string | null;
  kycRequestId?: string | null;
  merchantId?: string | null;
  merchantKey: string;
  documentImageBase64: string;
  selfieImageBase64: string;
  reference?: FaceReferenceType;
  idempotencyKey?: string;
  ip?: string | null;
}): Promise<FaceVerificationRecord | null> {
  const mode = faceMatchMode();
  if (!faceMatchEnabled() || mode === 'off') return null;

  const { thresholdAuto, thresholdReject, model, detector } = configuredThresholds();
  const reference: FaceReferenceType = input.reference === 'RENIEC_PHOTO' ? 'RENIEC_PHOTO' : 'DNI_CARD';

  // Validar imágenes en RAM (magic bytes + tope ~2.6 MB). Nunca se escriben a disco.
  const docDecoded = decodeBase64Image(input.documentImageBase64);
  const selfieDecoded = decodeBase64Image(input.selfieImageBase64);
  if (!docDecoded || !selfieDecoded) {
    const err = Object.assign(
      new Error('Las imágenes deben ser JPEG, PNG o WebP válidos de hasta 2.5 MB.'),
      { status: 422, code: 'UNSUPPORTED_FORMAT' }
    );
    throw err;
  }

  // Hashes SHA-256 no reversibles: sirven solo para deduplicar solicitudes, nunca para reconstruir la imagen.
  const docSha = sha256Hex(docDecoded.buffer);
  const selfieSha = sha256Hex(selfieDecoded.buffer);

  // Tope diario por comercio y global (lanza 429 si se excede).
  await checkAndLogFaceVerification(input.merchantKey);

  const verificationId = randomId('fv', 10);
  const createdAt = new Date().toISOString();

  if (!faceVisionConfigured()) {
    return persistAndAuditFailure({
      verificationId,
      sessionId: input.sessionId ?? null,
      kycRequestId: input.kycRequestId ?? null,
      merchantId: input.merchantId ?? null,
      reference,
      mode,
      thresholdAuto,
      thresholdReject,
      model,
      detector,
      docSha,
      selfieSha,
      errorCode: 'FACE_UNAVAILABLE',
      createdAt,
      ip: input.ip ?? null
    });
  }

  try {
    const res = await callFaceVisionVerify({
      requestId: verificationId,
      idempotencyKey: input.idempotencyKey || `${input.kycRequestId ?? input.sessionId ?? verificationId}:${docSha.slice(0, 12)}:${selfieSha.slice(0, 12)}`,
      documentImageBase64: docDecoded.buffer.toString('base64'),
      selfieImageBase64: selfieDecoded.buffer.toString('base64'),
      reference,
      model,
      detector
    });

    const policyDecision = classifyFacePolicy(res.decision, res.distance, thresholdAuto, thresholdReject);
    const record: FaceVerificationRecord = {
      id: verificationId,
      session_id: input.sessionId ?? null,
      kyc_request_id: input.kycRequestId ?? null,
      merchant_id: input.merchantId ?? null,
      reference_type: reference,
      mode,
      decision: policyDecision,
      distance: res.distance,
      threshold_auto: thresholdAuto,
      threshold_reject: thresholdReject,
      model: res.model || model,
      detector: res.detector || detector,
      metric: res.metric || 'cosine',
      service_version: res.service_version || 'unknown',
      anti_spoof: res.anti_spoof ?? null,
      faces: res.faces ?? null,
      elapsed_ms: Number.isFinite(res.elapsed_ms) ? Math.round(res.elapsed_ms) : null,
      error_code: res.error_code ?? null,
      created_at: createdAt
    };

    await db.run(
      `INSERT INTO face_verifications (
         id, session_id, kyc_request_id, merchant_id, reference_type, mode, decision, distance,
         threshold_auto, threshold_reject, model, detector, metric, service_version,
         anti_spoof_json, faces_json, doc_image_sha256, selfie_image_sha256, elapsed_ms, error_code, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.session_id,
      record.kyc_request_id,
      record.merchant_id,
      record.reference_type,
      record.mode,
      record.decision,
      record.distance,
      record.threshold_auto,
      record.threshold_reject,
      record.model,
      record.detector,
      record.metric,
      record.service_version,
      record.anti_spoof ? JSON.stringify(record.anti_spoof) : null,
      record.faces ? JSON.stringify(record.faces) : null,
      docSha,
      selfieSha,
      record.elapsed_ms,
      record.error_code,
      record.created_at
    );

    await audit({
      actorType: 'SYSTEM',
      actorId: input.merchantId ?? input.sessionId ?? null,
      action: 'FACE_MATCH_EVALUATED',
      target: input.kycRequestId ?? record.id,
      result: 'OK',
      ip: input.ip ?? null,
      details: {
        verification_id: record.id,
        mode: record.mode,
        decision: record.decision,
        distance: record.distance,
        model: record.model,
        detector: record.detector,
        service_version: record.service_version
      }
    });

    return record;
  } catch (err) {
    // Error 4xx de validación del servicio (imagen corrupta/no soportada) se propaga solo si es 413/422;
    // errores de red/5xx/timeout/auth degradan limpiamente a FACE_UNAVAILABLE para no bloquear el KYC.
    if (err instanceof FaceVisionError && (err.status === 413 || err.status === 422)) {
      throw Object.assign(new Error(err.message), { status: err.status, code: err.code });
    }
    const errCode = err instanceof FaceVisionError ? err.code : 'FACE_UNAVAILABLE';
    return persistAndAuditFailure({
      verificationId,
      sessionId: input.sessionId ?? null,
      kycRequestId: input.kycRequestId ?? null,
      merchantId: input.merchantId ?? null,
      reference,
      mode,
      thresholdAuto,
      thresholdReject,
      model,
      detector,
      docSha,
      selfieSha,
      errorCode: errCode,
      createdAt,
      ip: input.ip ?? null
    });
  }
}

async function persistAndAuditFailure(params: {
  verificationId: string;
  sessionId: string | null;
  kycRequestId: string | null;
  merchantId: string | null;
  reference: FaceReferenceType;
  mode: FaceMatchMode;
  thresholdAuto: number;
  thresholdReject: number;
  model: string;
  detector: string;
  docSha: string;
  selfieSha: string;
  errorCode: string;
  createdAt: string;
  ip: string | null;
}): Promise<FaceVerificationRecord> {
  const record: FaceVerificationRecord = {
    id: params.verificationId,
    session_id: params.sessionId,
    kyc_request_id: params.kycRequestId,
    merchant_id: params.merchantId,
    reference_type: params.reference,
    mode: params.mode,
    decision: 'FACE_UNAVAILABLE',
    distance: null,
    threshold_auto: params.thresholdAuto,
    threshold_reject: params.thresholdReject,
    model: params.model,
    detector: params.detector,
    metric: 'cosine',
    service_version: 'unavailable',
    anti_spoof: null,
    faces: null,
    elapsed_ms: null,
    error_code: params.errorCode,
    created_at: params.createdAt
  };

  await db.run(
    `INSERT INTO face_verifications (
       id, session_id, kyc_request_id, merchant_id, reference_type, mode, decision, distance,
       threshold_auto, threshold_reject, model, detector, metric, service_version,
       doc_image_sha256, selfie_image_sha256, error_code, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'cosine', 'unavailable', ?, ?, ?, ?)`,
    record.id,
    record.session_id,
    record.kyc_request_id,
    record.merchant_id,
    record.reference_type,
    record.mode,
    record.decision,
    record.threshold_auto,
    record.threshold_reject,
    record.model,
    record.detector,
    params.docSha,
    params.selfieSha,
    record.error_code,
    record.created_at
  );

  await audit({
    actorType: 'SYSTEM',
    actorId: params.merchantId ?? params.sessionId ?? null,
    action: 'FACE_MATCH_UNAVAILABLE',
    target: params.kycRequestId ?? record.id,
    result: 'FAILED',
    ip: params.ip,
    details: { verification_id: record.id, mode: record.mode, error_code: params.errorCode }
  });

  return record;
}

export async function getLatestFaceVerificationForKyc(
  kycRequestId: string,
  sessionId: string
): Promise<FaceSecondOpinionSummary | null> {
  const row = await db.get<Record<string, any>>(
    `SELECT id, mode, decision, distance, threshold_auto, threshold_reject, model, detector,
            metric, service_version, anti_spoof_json, error_code, created_at
     FROM face_verifications
     WHERE kyc_request_id = ? OR session_id = ?
     ORDER BY created_at DESC LIMIT 1`,
    kycRequestId,
    sessionId
  );
  if (!row) return null;
  let antiSpoof: FaceAntiSpoofSignal | null = null;
  if (typeof row.anti_spoof_json === 'string' && row.anti_spoof_json) {
    try {
      antiSpoof = JSON.parse(row.anti_spoof_json) as FaceAntiSpoofSignal;
    } catch {
      antiSpoof = null;
    }
  }
  return {
    verification_id: String(row.id),
    mode: (row.mode || 'shadow') as FaceMatchMode,
    decision: String(row.decision) as FaceDecision,
    distance: row.distance === null || row.distance === undefined ? null : Number(row.distance),
    threshold_auto: Number(row.threshold_auto),
    threshold_reject: Number(row.threshold_reject),
    model: String(row.model),
    detector: String(row.detector),
    metric: String(row.metric || 'cosine'),
    service_version: String(row.service_version),
    anti_spoof: antiSpoof,
    error_code: row.error_code ? String(row.error_code) : null,
    evaluated_at: String(row.created_at)
  };
}

/**
 * Aplica la política de segunda opinión sobre el resultado de Didit:
 * - En `off` o `shadow`: JAMÁS altera el veredicto de Didit.
 * - En `enforce`: solo puede escalar un `APPROVED` de Didit a `IN_REVIEW` ante `NO_MATCH`
 *   (motivo `FACE_MISMATCH_SECOND_OPINION`) o `GRAY_ZONE` (`FACE_GRAY_ZONE_REVIEW` si está habilitado).
 * - Nunca aprueba sola y nunca bloquea KYC si DeepFace devuelve `FACE_UNAVAILABLE` o `INCONCLUSIVE`.
 */
export function applySecondOpinionToKycOutcome<T extends 'APPROVED' | 'REJECTED' | 'IN_REVIEW' | 'IN_PROGRESS'>(
  diditOutcome: T,
  diditReason: string | null,
  secondOpinion: FaceSecondOpinionSummary | null,
  activeMode: FaceMatchMode = faceMatchMode()
): { outcome: T | 'IN_REVIEW'; reason: string | null } {
  if (!secondOpinion || activeMode !== 'enforce') {
    return { outcome: diditOutcome, reason: diditReason };
  }
  if (diditOutcome !== 'APPROVED') {
    return { outcome: diditOutcome, reason: diditReason };
  }
  if (secondOpinion.decision === 'NO_MATCH') {
    return { outcome: 'IN_REVIEW', reason: 'FACE_MISMATCH_SECOND_OPINION' };
  }
  if (secondOpinion.decision === 'GRAY_ZONE' && process.env.FACE_GRAY_ZONE_REVIEW_ENABLED !== '0') {
    return { outcome: 'IN_REVIEW', reason: 'FACE_GRAY_ZONE_REVIEW' };
  }
  return { outcome: diditOutcome, reason: diditReason };
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return Number(sorted[idx].toFixed(4));
}

/**
 * Telemetría agregada para monitoreo semanal de deriva (sección 11 #8) y puerta de Fase 4 (modo shadow).
 * Cero PII, cero imágenes, cero hashes.
 */
export async function getFaceMatchMetrics(windowDays = 7): Promise<{
  window_days: number;
  total: number;
  by_decision: Record<string, number>;
  by_mode: Record<string, number>;
  gray_zone_rate: number | null;
  no_face_rate: number | null;
  unavailable_rate: number | null;
  distance_percentiles: { p50: number | null; p90: number | null; p95: number | null };
  latency_ms_percentiles: { p50: number | null; p95: number | null };
  didit_agreement: { compared: number; agreed: number; disagreed: number; agreement_rate: number | null };
  ops_labels: Record<string, number>;
  shadow_gate_100_reached: boolean;
}> {
  const safeDays = Math.max(1, Math.min(90, Math.floor(windowDays)));
  const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000).toISOString();
  const rows = await db.all<Record<string, any>>(
    `SELECT fv.decision, fv.mode, fv.distance, fv.elapsed_ms, fv.ops_label, kr.decision_summary_json
     FROM face_verifications fv
     LEFT JOIN kyc_requests kr ON kr.id = fv.kyc_request_id
     WHERE fv.created_at >= ?
     ORDER BY fv.created_at DESC
     LIMIT 5000`,
    since
  );

  const byDecision: Record<string, number> = {};
  const byMode: Record<string, number> = {};
  const opsLabels: Record<string, number> = {};
  const distances: number[] = [];
  const latencies: number[] = [];
  let compared = 0;
  let agreed = 0;
  let disagreed = 0;

  for (const r of rows) {
    const dec = String(r.decision || 'UNKNOWN');
    const mode = String(r.mode || 'unknown');
    byDecision[dec] = (byDecision[dec] || 0) + 1;
    byMode[mode] = (byMode[mode] || 0) + 1;
    if (r.ops_label) opsLabels[String(r.ops_label)] = (opsLabels[String(r.ops_label)] || 0) + 1;
    if (typeof r.distance === 'number' && Number.isFinite(r.distance)) distances.push(r.distance);
    if (typeof r.elapsed_ms === 'number' && Number.isFinite(r.elapsed_ms)) latencies.push(r.elapsed_ms);

    if (r.decision_summary_json && (dec === 'MATCH' || dec === 'NO_MATCH')) {
      try {
        const sum = JSON.parse(String(r.decision_summary_json));
        const diditStatus = String(sum?.face_match?.status || '').toUpperCase();
        if (diditStatus === 'APPROVED' || diditStatus === 'DECLINED') {
          compared += 1;
          const same = (diditStatus === 'APPROVED' && dec === 'MATCH') || (diditStatus === 'DECLINED' && dec === 'NO_MATCH');
          if (same) agreed += 1;
          else disagreed += 1;
        }
      } catch {
        /* ignorar JSON malformado */
      }
    }
  }

  distances.sort((a, b) => a - b);
  latencies.sort((a, b) => a - b);
  const total = rows.length;
  const rate = (n: number) => (total > 0 ? Number((n / total).toFixed(4)) : null);

  return {
    window_days: safeDays,
    total,
    by_decision: byDecision,
    by_mode: byMode,
    gray_zone_rate: rate(byDecision.GRAY_ZONE || 0),
    no_face_rate: rate((byDecision.NO_FACE || 0) + (byDecision.MULTIPLE_FACES || 0)),
    unavailable_rate: rate((byDecision.FACE_UNAVAILABLE || 0) + (byDecision.INCONCLUSIVE || 0)),
    distance_percentiles: {
      p50: percentile(distances, 0.5),
      p90: percentile(distances, 0.9),
      p95: percentile(distances, 0.95)
    },
    latency_ms_percentiles: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95)
    },
    didit_agreement: {
      compared,
      agreed,
      disagreed,
      agreement_rate: compared > 0 ? Number((agreed / compared).toFixed(4)) : null
    },
    ops_labels: opsLabels,
    shadow_gate_100_reached: total >= 100
  };
}

/** Purga automática de registros antiguos de topes de uso facial (> retentionDays días). */
export async function pruneOldFaceUsageLog(retentionDays = 30): Promise<{ deleted: number }> {
  const cutoff = new Date(Date.now() - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000).toISOString();
  const res = await db.run('DELETE FROM face_usage_log WHERE created_at < ?', cutoff);
  return { deleted: res.changes };
}

/**
 * Revoca consentimiento biométrico facial (Ley 29733 art. 13.6 y derechos ARCO)
 * dejando constancia auditable en WORM sin alterar el historial no biométrico de decisiones ya tomadas.
 */
export async function revokeBiometricConsent(actorId: string, ip: string | null = null): Promise<{ revoked_count: number; revoked_at: string }> {
  const now = new Date().toISOString();
  const upd = await db.run(
    `UPDATE legal_consents
     SET biometric_revoked_at = ?
     WHERE actor_id = ? AND biometric_face_accepted = TRUE AND biometric_revoked_at IS NULL`,
    now,
    actorId
  );
  await audit({
    actorType: 'MERCHANT',
    actorId,
    action: 'BIOMETRIC_CONSENT_REVOKED',
    target: actorId,
    result: 'OK',
    ip,
    details: { revoked_count: upd.changes }
  });
  return { revoked_count: upd.changes, revoked_at: now };
}
