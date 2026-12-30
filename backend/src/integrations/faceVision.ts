// Cliente HTTP del servicio independiente de visión facial (face-vision Python/ONNX).
// - Autenticación servicio-a-servicio HMAC-SHA256 sobre `{timestamp}.{canonicalJson(body)}`.
// - Idempotency-Key por solicitud.
// - Timeout 10 s; máximo 1 reintento solo en error de red o HTTP 5xx (nunca en 4xx).
// - Nunca envía PII (DNI, nombre, teléfono ni correo): solo request_id opaco e imágenes.
import { canonicalJson, hmac } from '../security/crypto.js';
import { isProdEnv } from '../security/config.js';

const DEFAULT_TIMEOUT_MS = 10_000;

export type FaceMatchMode = 'off' | 'shadow' | 'enforce';
export type FaceReferenceType = 'DNI_CARD' | 'RENIEC_PHOTO';
export type FaceDecision =
  | 'MATCH'
  | 'NO_MATCH'
  | 'GRAY_ZONE'
  | 'NO_FACE'
  | 'MULTIPLE_FACES'
  | 'INCONCLUSIVE'
  | 'FACE_UNAVAILABLE';

export interface FaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FaceAntiSpoofSignal {
  document_is_real: boolean | null;
  selfie_is_real: boolean | null;
  score: number | null;
}

export interface FaceVisionVerifyResponse {
  decision: Exclude<FaceDecision, 'FACE_UNAVAILABLE'>;
  distance: number | null;
  threshold_auto: number;
  threshold_reject: number;
  model: string;
  detector: string;
  metric: string;
  service_version: string;
  anti_spoof: FaceAntiSpoofSignal | null;
  faces: {
    document: FaceBox | null;
    selfie: FaceBox | null;
  };
  doc_image_sha256?: string;
  selfie_image_sha256?: string;
  error_code?: string;
  elapsed_ms: number;
}

export class FaceVisionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'FaceVisionError';
  }
}

export function faceMatchEnabled(): boolean {
  const featureFlag = (process.env.KUOTA_FEATURE_FACE_MATCH || '').trim().toLowerCase();
  if (featureFlag === '0' || featureFlag === 'false') return false;
  if (isProdEnv() && featureFlag !== '1' && featureFlag !== 'true') return false;
  const raw = (process.env.FACE_MATCH_ENABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function faceMatchMode(): FaceMatchMode {
  if (!faceMatchEnabled()) return 'off';
  const raw = (process.env.FACE_MATCH_MODE || 'shadow').trim().toLowerCase();
  if (raw === 'enforce') return 'enforce';
  if (raw === 'off') return 'off';
  return 'shadow';
}

export function faceVisionConfigured(): boolean {
  return Boolean((process.env.FACE_VISION_URL || '').trim() && (process.env.FACE_VISION_HMAC_SECRET || '').trim());
}

export function signFaceVisionPayload(secret: string, timestampSec: number, payload: Record<string, unknown>): string {
  return hmac(secret, `${timestampSec}.${canonicalJson(payload)}`, 'hex');
}

function baseUrl(): string {
  return (process.env.FACE_VISION_URL || '').trim().replace(/\/+$/, '');
}

function timeoutMs(): number {
  const parsed = Number(process.env.FACE_VISION_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed >= 500 && parsed <= 20_000 ? parsed : DEFAULT_TIMEOUT_MS;
}

export async function callFaceVisionVerify(input: {
  requestId: string;
  idempotencyKey?: string;
  documentImageBase64: string;
  selfieImageBase64: string;
  reference: FaceReferenceType;
  model?: string;
  detector?: string;
}): Promise<FaceVisionVerifyResponse> {
  const url = baseUrl();
  const secret = (process.env.FACE_VISION_HMAC_SECRET || '').trim();
  if (!url || !secret) {
    throw new FaceVisionError(503, 'FACE_VISION_NOT_CONFIGURED', 'Servicio de visión facial no configurado.');
  }

  const body: Record<string, unknown> = {
    request_id: input.requestId,
    document_image: input.documentImageBase64,
    selfie_image: input.selfieImageBase64,
    reference: input.reference
  };
  if (input.model) body.model = input.model;
  if (input.detector) body.detector = input.detector;

  const idemKey = (input.idempotencyKey || input.requestId).trim();
  const serialized = JSON.stringify(body);
  const maxAttempts = 2; // Máximo 1 reintento, exclusivamente en error de red o 5xx.

  let lastErr: FaceVisionError | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ts = Math.floor(Date.now() / 1000);
    const sig = signFaceVisionPayload(secret, ts, body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs());
    try {
      const res = await fetch(`${url}/v1/face/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Timestamp': String(ts),
          'X-Signature-V2': sig,
          'Idempotency-Key': idemKey
        },
        body: serialized,
        signal: controller.signal
      });
      const json = (await res.json().catch(() => null)) as Record<string, any> | null;
      if (!res.ok) {
        const errCode = typeof json?.error?.code === 'string' ? json.error.code : `HTTP_${res.status}`;
        const errMsg = typeof json?.error?.message === 'string' ? json.error.message : `Face Vision respondió HTTP ${res.status}.`;
        const err = new FaceVisionError(res.status, errCode, errMsg);
        // 4xx nunca se reintenta.
        if (res.status < 500) throw err;
        lastErr = err;
        continue;
      }
      if (!json || typeof json.decision !== 'string') {
        throw new FaceVisionError(502, 'INVALID_RESPONSE', 'Respuesta inesperada del servicio de visión facial.');
      }
      return json as FaceVisionVerifyResponse;
    } catch (e) {
      if (e instanceof FaceVisionError) {
        if (e.status > 0 && e.status < 500) throw e;
        lastErr = e;
      } else {
        const isAbort = (e as Error)?.name === 'AbortError';
        lastErr = new FaceVisionError(
          0,
          isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
          isAbort ? 'Tiempo de espera agotado al consultar visión facial.' : 'No se pudo conectar con el servicio de visión facial.'
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr ?? new FaceVisionError(503, 'FACE_UNAVAILABLE', 'Servicio de visión facial no disponible.');
}
