// Kuota v5.5 · Servicio de Visión IA Multimodal (OCR) y descarga segura de capturas de vouchers WhatsApp (Meta Cloud API)
// Extrae monto, canal (Yape/Plin/BCP/BBVA/Interbank/Scotiabank), nro. de operación, cód. de seguridad (3 dígitos) y pagador
// desde screenshots reales, calcula SHA-256 binario anti-fraude y guarda miniatura segura en store_product_media.
import { decryptSecret, sha256Hex } from '../security/crypto.js';
import {
  callGeminiWithPool,
  isLikelyGeminiApiKey,
  normalizeActiveGeminiModel,
  resolveGeminiKeyPool
} from '../integrations/geminiPool.js';
import { saveValidatedProductMedia } from '../routes/agent/merchantTools.js';
import { parseWhatsAppVoucherText, type PaymentChannel } from './reconciliation.service.js';

const MAX_VISION_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB máx. para análisis Visión

export interface IncomingVoucherMedia {
  kind: 'image';
  base64?: string;
  mediaUrl?: string;
  metaMediaId?: string;
  mimeType?: string;
  caption?: string;
  externalSha256?: string;
}

export interface VoucherVisionResult {
  ok: boolean;
  isVoucher: boolean;
  provider: 'GEMINI_VISION' | 'OPENAI_VISION' | 'CAPTION_FALLBACK';
  channel: PaymentChannel;
  bankName: string;
  amountCents: number | null;
  operationRef: string | null;
  securityCode: string | null;
  payerName: string | null;
  orderIdHint: string | null;
  imageSha256: string | null;
  imageUrl: string | null;
  rawExtractedJson: Record<string, unknown> | null;
  summaryText: string;
}

function detectMimeFromMagic(buf: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function resolveVisionProvider(cfg?: Record<string, any>): { provider: 'GEMINI' | 'OPENAI' | 'NONE'; apiKey: string | null; model: string; baseUrl?: string } {
  const pref = String(cfg?.ai_provider || 'AUTO').toUpperCase();
  const customKey = cfg?.ai_api_key_enc ? decryptSecret(String(cfg.ai_api_key_enc)) : null;
  const geminiKeys = resolveGeminiKeyPool(pref === 'GEMINI' || isLikelyGeminiApiKey(customKey) ? customKey : null);
  const geminiKey = geminiKeys[0] || null;
  const openaiKey = (pref === 'OPENAI' && customKey) || (customKey?.startsWith('sk-') ? customKey : null) || (process.env.OPENAI_API_KEY || '').trim() || null;

  if ((pref === 'GEMINI' || pref === 'AUTO') && geminiKey) {
    return {
      provider: 'GEMINI',
      apiKey: geminiKey,
      model: normalizeActiveGeminiModel(process.env.GEMINI_VISION_MODEL || process.env.GEMINI_MODEL)
    };
  }
  if ((pref === 'OPENAI' || pref === 'AUTO') && openaiKey) {
    return {
      provider: 'OPENAI',
      apiKey: openaiKey,
      model: process.env.OPENAI_VISION_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
      baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')
    };
  }
  return { provider: 'NONE', apiKey: null, model: 'caption-fallback' };
}

function isAllowedRemoteMediaUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !host ||
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::' ||
      host === '::1' ||
      host.startsWith('::ffff:') ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      host.endsWith('.localhost')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isAllowedMetaMediaHost(rawUrl: string): boolean {
  if (!isAllowedRemoteMediaUrl(rawUrl)) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host.endsWith('.fbsbx.com') || host.endsWith('.fbcdn.net') || host.endsWith('.whatsapp.net') || host === 'lookaside.fbsbx.com';
  } catch {
    return false;
  }
}

async function fetchBufferWithTimeout(url: string, headers: Record<string, string>, timeoutMs = 8000): Promise<Buffer | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    // SEC-13: bloquear redirects HTTP para evitar bypass de validación SSRF hacia IPs privadas/metadata.
    const res = await fetch(url, { headers, redirect: 'error', signal: ac.signal });
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength === 0 || arr.byteLength > MAX_VISION_IMAGE_BYTES) return null;
    return Buffer.from(arr);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Obtiene los bytes reales y validados (JPEG/PNG/WebP) de una captura enviada por Meta Cloud API o subida directa. */
export async function resolveVoucherImageBuffer(params: {
  media: IncomingVoucherMedia;
  metaAccessToken?: string | null;
}): Promise<{ buffer: Buffer; mimeType: 'image/jpeg' | 'image/png' | 'image/webp' } | null> {
  const { media } = params;

  // 1. Base64 directo (subida desde App/Studio)
  if (typeof media.base64 === 'string' && media.base64.trim()) {
    const cleaned = media.base64.trim().replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '').replace(/\s+/g, '');
    if (/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
      const buf = Buffer.from(cleaned, 'base64');
      if (buf.length >= 16 && buf.length <= MAX_VISION_IMAGE_BYTES) {
        const mime = detectMimeFromMagic(buf);
        if (mime) return { buffer: buf, mimeType: mime };
      }
    }
  }

  // 2. Descarga oficial desde Meta WhatsApp Business Cloud API v21.0
  if (media.metaMediaId && params.metaAccessToken) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    try {
      const metaRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(media.metaMediaId)}`, {
        headers: { Authorization: `Bearer ${params.metaAccessToken}` },
        signal: ac.signal
      });
      if (metaRes.ok) {
        const info = (await metaRes.json().catch(() => ({}))) as { url?: string };
        if (info.url && isAllowedMetaMediaHost(info.url)) {
          const buf = await fetchBufferWithTimeout(info.url, { Authorization: `Bearer ${params.metaAccessToken}` });
          const mime = buf ? detectMimeFromMagic(buf) : null;
          if (buf && mime) return { buffer: buf, mimeType: mime };
        }
      }
    } catch {
      /* fallo de red controlado */
    } finally {
      clearTimeout(timer);
    }
  }

  // 3. Descarga HTTPS pública segura (protegida contra SSRF)
  if (media.mediaUrl && isAllowedRemoteMediaUrl(media.mediaUrl)) {
    const buf = await fetchBufferWithTimeout(media.mediaUrl, {});
    const mime = buf ? detectMimeFromMagic(buf) : null;
    if (buf && mime) return { buffer: buf, mimeType: mime };
  }

  return null;
}

const VISION_OCR_PROMPT = `Analiza esta imagen enviada por un cliente en Perú. Determina si es un comprobante / captura de pantalla de pago (Yape, Plin, BCP, BBVA, Interbank, Scotiabank, transferencia bancaria o billetera).
Devuelve EXCLUSIVAMENTE un objeto JSON válido con esta estructura exacta:
{
  "is_payment_voucher": boolean,
  "channel": "YAPE" | "PLIN" | "BANK",
  "bank_name": "YAPE" | "PLIN" | "BCP" | "BBVA" | "INTERBANK" | "SCOTIABANK" | "BANCO",
  "amount_soles": number | null,
  "operation_ref": string | null,
  "security_code": string | null,
  "payer_name": string | null,
  "recipient_name": string | null,
  "timestamp_text": string | null,
  "confidence": number
}
Reglas estrictas:
- Si es Yape, extrae el código de seguridad de 3 dígitos en "security_code" (ej. "482") y el número de operación si aparece en "operation_ref".
- "amount_soles" debe ser un número positivo en soles (ej. 155.5) sin símbolo S/.
- Si NO es un comprobante de pago (foto de producto, meme, selfie, etc.), responde {"is_payment_voucher": false, "confidence": 0}.`;

async function callVisionApi(
  buf: Buffer,
  mimeType: string,
  cfg?: Record<string, any>
): Promise<{ provider: 'GEMINI_VISION' | 'OPENAI_VISION'; json: Record<string, any> } | null> {
  const ai = resolveVisionProvider(cfg);
  if (ai.provider === 'NONE' || !ai.apiKey) return null;

  const b64 = buf.toString('base64');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 14_000);
  try {
    if (ai.provider === 'GEMINI') {
      const customKey = cfg?.ai_api_key_enc ? decryptSecret(String(cfg.ai_api_key_enc)) : null;
      const gemRes = await callGeminiWithPool({
        contents: [
          {
            role: 'user',
            parts: [
              { text: VISION_OCR_PROMPT },
              { inline_data: { mime_type: mimeType, data: b64 } }
            ]
          }
        ],
        preferredModel: ai.model,
        temperature: 0.1,
        thinkingBudget: 128,
        timeoutMs: 9500,
        merchantCustomKey: customKey,
        merchantId: cfg?.merchant_id ? String(cfg.merchant_id) : null
      });
      if (gemRes?.json) {
        return { provider: 'GEMINI_VISION', json: gemRes.json };
      }
      return null;
    }

    if (ai.provider === 'OPENAI') {
      const res = await fetch(`${ai.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ai.apiKey}` },
        signal: ac.signal,
        body: JSON.stringify({
          model: ai.model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: VISION_OCR_PROMPT },
                { type: 'image_url', image_url: { url: `data:${mimeType};base64,${b64}` } }
              ]
            }
          ]
        })
      });
      if (!res.ok) return null;
      const data = (await res.json()) as Record<string, any>;
      const rawText = String(data?.choices?.[0]?.message?.content || '').trim();
      if (!rawText) return null;
      return { provider: 'OPENAI_VISION', json: JSON.parse(rawText) };
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  return null;
}

/**
 * Pipeline completo de análisis de captura de voucher:
 * 1. Valida y descarga la imagen real (JPEG/PNG/WebP).
 * 2. Calcula `image_sha256` binario (anti-fraude por screenshot reutilizado).
 * 3. Aloja copia verificada en `store_product_media` (si <= 900 KB) para auditoría visual en Studio y App.
 * 4. Ejecuta Visión IA (Gemini / OpenAI) o fallback determinístico por caption/texto OCR.
 */
export async function analyzeVoucherScreenshot(params: {
  merchantId: string;
  origin: string;
  media: IncomingVoucherMedia;
  caption?: string;
  agentConfig?: Record<string, any>;
  metaAccessToken?: string | null;
}): Promise<VoucherVisionResult> {
  const caption = String(params.caption || params.media.caption || '').trim();
  const parsedCaption = parseWhatsAppVoucherText(caption);

  const resolved = await resolveVoucherImageBuffer({
    media: params.media,
    metaAccessToken: params.metaAccessToken
  });

  const imageSha256 = resolved
    ? sha256Hex(resolved.buffer)
    : params.media.externalSha256
      ? sha256Hex(String(params.media.externalSha256))
      : null;

  let hostedImageUrl: string | null = null;
  if (resolved && resolved.buffer.length <= 900 * 1024) {
    const saved = await saveValidatedProductMedia(
      params.merchantId,
      `data:${resolved.mimeType};base64,${resolved.buffer.toString('base64')}`,
      params.origin
    ).catch(() => ({ ok: false as const }));
    if (saved.ok) hostedImageUrl = saved.media_url;
  }

  // Intentar Visión IA multimodal (Gemini 2.5 Flash / GPT-4o-mini) cuando hay bytes reales y llave configurada
  const vision = resolved ? await callVisionApi(resolved.buffer, resolved.mimeType, params.agentConfig) : null;

  if (vision?.json) {
    const j = vision.json;
    const isVoucher = j.is_payment_voucher === true || (Number(j.amount_soles) >= 1 && Boolean(j.operation_ref || j.security_code));
    const amountFromVision = Number.isFinite(Number(j.amount_soles)) && Number(j.amount_soles) >= 1 ? Math.round(Number(j.amount_soles) * 100) : null;
    const amountCents = amountFromVision ?? parsedCaption.amountCents;
    const chRaw = String(j.channel || '').toUpperCase();
    const channel: PaymentChannel = chRaw === 'YAPE' || chRaw === 'PLIN' || chRaw === 'BANK' ? chRaw : parsedCaption.channel;
    const bankName = typeof j.bank_name === 'string' && j.bank_name.trim() ? j.bank_name.trim().toUpperCase().slice(0, 24) : parsedCaption.bankName;
    const securityCode =
      typeof j.security_code === 'string' && /\d{3}/.test(j.security_code)
        ? j.security_code.match(/(\d{3})/)![1]
        : parsedCaption.securityCode;
    const operationRef =
      typeof j.operation_ref === 'string' && j.operation_ref.trim().length >= 3
        ? j.operation_ref.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 40)
        : parsedCaption.operationRef || (securityCode ? `SEG-${securityCode}` : null);
    const payerName =
      typeof j.payer_name === 'string' && j.payer_name.trim().length >= 2
        ? j.payer_name.trim().slice(0, 80)
        : parsedCaption.payerName;

    return {
      ok: true,
      isVoucher,
      provider: vision.provider,
      channel,
      bankName,
      amountCents,
      operationRef,
      securityCode,
      payerName,
      orderIdHint: parsedCaption.orderIdHint,
      imageSha256,
      imageUrl: hostedImageUrl,
      rawExtractedJson: j,
      summaryText: caption || `[Captura ${bankName} leída por ${vision.provider}]`
    };
  }

  // Fallback determinístico por pie de foto / texto OCR + huella binaria SHA-256 de la imagen
  const hasAmount = parsedCaption.amountCents !== null && parsedCaption.amountCents >= 100;
  return {
    ok: Boolean(resolved || hasAmount),
    isVoucher: Boolean(parsedCaption.isVoucher || hasAmount),
    provider: 'CAPTION_FALLBACK',
    channel: parsedCaption.channel,
    bankName: parsedCaption.bankName,
    amountCents: parsedCaption.amountCents,
    operationRef: parsedCaption.operationRef,
    securityCode: parsedCaption.securityCode,
    payerName: parsedCaption.payerName,
    orderIdHint: parsedCaption.orderIdHint,
    imageSha256,
    imageUrl: hostedImageUrl,
    rawExtractedJson: null,
    summaryText: caption || '[Imagen recibida por WhatsApp]'
  };
}
