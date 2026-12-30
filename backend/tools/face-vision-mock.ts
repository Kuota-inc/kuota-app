// Mock local del servicio Kuota Face Vision (mismo contrato HTTP, HMAC-SHA256 e idempotencia
// que face-vision/app/main.py) para desarrollo y pruebas sin levantar el contenedor Python.
//   npx tsx backend/tools/face-vision-mock.ts  →  http://localhost:8090
// Reglas deterministas para pruebas:
//   - request_id contiene "nomatch"   → NO_MATCH (distance 0.62)
//   - request_id contiene "gray"      → GRAY_ZONE (distance 0.37)
//   - request_id contiene "noface"    → NO_FACE (distance null)
//   - request_id contiene "multiface" → MULTIPLE_FACES (distance null)
//   - request_id contiene "timeout"   → INCONCLUSIVE (error_code TIMEOUT)
//   - request_id contiene "error500"  → HTTP 500
//   - caso normal                     → MATCH (distance 0.21)
import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import { canonicalJson, hmac, safeEqual, sha256Hex } from '../src/security/crypto.js';
import { decodeBase64Image } from '../src/services/dniOcr.service.js';

const PORT = Number(process.env.FACE_VISION_MOCK_PORT) || 8090;
const MODEL = process.env.FACE_MATCH_MODEL || 'Facenet512';
const DETECTOR = process.env.FACE_MATCH_DETECTOR || 'yunet';
const TH_AUTO = Number(process.env.FACE_AUTO_THRESHOLD ?? 0.30);
const TH_REJECT = Number(process.env.FACE_REJECT_THRESHOLD ?? 0.45);
const TIMESTAMP_TOLERANCE_SEC = 300;

export interface FaceVisionMockOptions {
  secret: string;
  model?: string;
  detector?: string;
  thresholdAuto?: number;
  thresholdReject?: number;
  /** Permite forzar una decisión por request_id en pruebas. */
  override?: (requestId: string, body: Record<string, any>) => { status?: number; body: Record<string, any> } | null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

function payloadDigest(body: Record<string, any>): string {
  const h = crypto.createHash('sha256');
  for (const k of ['request_id', 'reference', 'model', 'detector', 'document_image', 'selfie_image']) {
    const v = body[k];
    h.update(`${k}:${v === undefined || v === null ? '' : String(v)}\n`);
  }
  return h.digest('hex');
}

export function createFaceVisionMockServer(opts: FaceVisionMockOptions): http.Server {
  const model = opts.model ?? MODEL;
  const detector = opts.detector ?? DETECTOR;
  const thAuto = opts.thresholdAuto ?? TH_AUTO;
  const thReject = opts.thresholdReject ?? TH_REJECT;
  const idemCache = new Map<string, { payloadHash: string; response: Record<string, any> }>();

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, service: 'kuota-face-vision-mock' });
    }
    if (req.method === 'GET' && url.pathname === '/readyz') {
      return sendJson(res, 200, { ready: true, model, detector });
    }
    if (req.method === 'GET' && url.pathname === '/version') {
      return sendJson(res, 200, {
        service_version: '1.0.0-mock',
        image_sha: 'mock',
        model,
        detector,
        metric: 'cosine',
        ready: true
      });
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/face/verify') {
      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    }

    const raw = await readBody(req);
    let body: Record<string, any>;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { error: { code: 'INVALID_JSON', message: 'JSON inválido.' } });
    }

    const tsRaw = String(req.headers['x-timestamp'] || '');
    const sigRaw = String(req.headers['x-signature-v2'] || req.headers['x-signature'] || '').trim().toLowerCase();
    const ts = Number(tsRaw);
    if (!tsRaw || !sigRaw || !Number.isInteger(ts)) {
      return sendJson(res, 401, { error: { code: 'INVALID_SIGNATURE', message: 'Falta firma HMAC o marca de tiempo.' } });
    }
    if (Math.abs(Math.floor(Date.now() / 1000) - ts) > TIMESTAMP_TOLERANCE_SEC) {
      return sendJson(res, 401, { error: { code: 'TIMESTAMP_OUT_OF_WINDOW', message: 'Timestamp fuera de ventana (±300 s).' } });
    }
    const expected = hmac(opts.secret, `${ts}.${canonicalJson(body)}`, 'hex');
    if (!safeEqual(sigRaw, expected)) {
      return sendJson(res, 401, { error: { code: 'INVALID_SIGNATURE', message: 'Firma HMAC inválida.' } });
    }

    const requestId = typeof body.request_id === 'string' ? body.request_id.trim() : '';
    if (requestId.length < 4 || requestId.length > 128) {
      return sendJson(res, 422, { error: { code: 'REQUEST_ID_INVALID', message: 'request_id obligatorio.' } });
    }
    if (body.reference !== 'DNI_CARD' && body.reference !== 'RENIEC_PHOTO') {
      return sendJson(res, 422, { error: { code: 'REFERENCE_INVALID', message: 'reference inválido.' } });
    }

    const docDec = decodeBase64Image(body.document_image);
    const selfieDec = decodeBase64Image(body.selfie_image);
    if (!docDec || !selfieDec) {
      return sendJson(res, 422, { error: { code: 'UNSUPPORTED_FORMAT', message: 'Formato de imagen inválido o > 2.6 MB.' } });
    }

    const idemHeader = String(req.headers['idempotency-key'] || '').trim();
    const idemKeys = [...new Set([idemHeader, `req:${requestId}`].filter(Boolean))];
    const pHash = payloadDigest(body);
    for (const k of idemKeys) {
      const hit = idemCache.get(k);
      if (hit) {
        if (!safeEqual(hit.payloadHash, pHash)) {
          return sendJson(res, 409, { error: { code: 'IDEMPOTENCY_CONFLICT', message: 'request_id repetido con distinto payload.' } });
        }
        return sendJson(res, 200, hit.response, { 'Idempotent-Replayed': 'true' });
      }
    }

    if (opts.override) {
      const custom = opts.override(requestId, body);
      if (custom) {
        const status = custom.status ?? 200;
        if (status === 200) {
          for (const k of idemKeys) idemCache.set(k, { payloadHash: pHash, response: custom.body });
        }
        return sendJson(res, status, custom.body);
      }
    }

    const low = requestId.toLowerCase();
    if (low.includes('error500')) {
      return sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Fallo simulado 500.' } });
    }

    const docSha = sha256Hex(docDec.buffer);
    const selfieSha = sha256Hex(selfieDec.buffer);
    let decision = 'MATCH';
    let distance: number | null = 0.214;
    let errorCode: string | undefined;
    if (low.includes('nomatch')) {
      decision = 'NO_MATCH';
      distance = 0.621;
    } else if (low.includes('gray')) {
      decision = 'GRAY_ZONE';
      distance = 0.372;
    } else if (low.includes('noface')) {
      decision = 'NO_FACE';
      distance = null;
      errorCode = 'FACE_NO_DETECTED';
    } else if (low.includes('multiface')) {
      decision = 'MULTIPLE_FACES';
      distance = null;
      errorCode = 'MULTIPLE_FACES';
    } else if (low.includes('timeout')) {
      decision = 'INCONCLUSIVE';
      distance = null;
      errorCode = 'TIMEOUT';
    }

    const response: Record<string, any> = {
      decision,
      distance,
      threshold_auto: thAuto,
      threshold_reject: thReject,
      model: typeof body.model === 'string' && body.model ? body.model : model,
      detector: typeof body.detector === 'string' && body.detector ? body.detector : detector,
      metric: 'cosine',
      service_version: '1.0.0-mock',
      anti_spoof: { document_is_real: true, selfie_is_real: true, score: 0.91 },
      faces: {
        document: distance === null ? null : { x: 42, y: 38, w: 120, h: 145 },
        selfie: distance === null ? null : { x: 110, y: 95, w: 220, h: 260 }
      },
      doc_image_sha256: docSha,
      selfie_image_sha256: selfieSha,
      ...(errorCode ? { error_code: errorCode } : {}),
      elapsed_ms: 48
    };

    for (const k of idemKeys) idemCache.set(k, { payloadHash: pHash, response });
    return sendJson(res, 200, response);
  });
}

// Ejecutar como servidor standalone si se invoca directamente
if (process.argv[1]?.endsWith('face-vision-mock.ts') || process.argv[1]?.endsWith('face-vision-mock.js')) {
  const secret = process.env.FACE_VISION_HMAC_SECRET || 'dev-face-vision-hmac-secret-32chars-min';
  const server = createFaceVisionMockServer({ secret });
  server.listen(PORT, () => {
    console.log(`Face Vision mock en http://localhost:${PORT} (model=${MODEL}, detector=${DETECTOR})`);
  });
}
