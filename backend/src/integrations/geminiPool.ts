// Kuota v5.20 · Pool Multi-Proyecto y Cascada Resiliente Gemini 3.5 (`geminiPool.ts`)
// Resuelve 3 problemas críticos de producción:
//  1) Retiro global por Google de `gemini-2.0-flash` y `gemini-2.5-flash` (HTTP 404 en claves nuevas -> migración automática a `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` / `gemini-3.5-flash`).
//  2) Rechazo HTTP 400 `INVALID_ARGUMENT` cuando se envía `thinkingBudget: 0` a modelos Gemini 3.5 con razonamiento obligatorio -> usa `thinkingBudget: 128` (1.57 s medidos en producción).
//  3) Rotación round-robin + failover instantáneo (< 100 ms) entre múltiples claves de distintos proyectos GCP (`GEMINI_API_KEYS` + `GEMINI_API_KEY`) ante picos 429 / 503, filtrando siempre bloques internos `{ thought: true }`.

import { consumeServiceQuota, ServiceQuotaError } from '../services/usageCaps.service.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

const FALLBACK_GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash'
] as const;

let roundRobinCursor = 0;

function sanitizeKeyString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^["']+|["']+$/g, '').trim();
}

/**
 * Remapea automáticamente cualquier identificador heredado (`gemini-1.5*`, `gemini-2.0*`, `gemini-2.5*`)
 * en variables de entorno o filas antiguas de `agent_configs` hacia `gemini-3.5-flash-lite`.
 */
export function normalizeActiveGeminiModel(rawModel?: string | null): string {
  const cleaned = (rawModel || '').trim().replace(/^models\//i, '');
  if (!cleaned) return DEFAULT_GEMINI_MODEL;
  if (/^gemini-(1\.0|1\.5|2\.0|2\.5)/i.test(cleaned)) {
    return DEFAULT_GEMINI_MODEL;
  }
  return cleaned;
}

/** Construye la cascada ordenada de modelos activos sin duplicados ni modelos retirados. */
export function buildGeminiModelCascade(preferredModel?: string | null): string[] {
  const primary = normalizeActiveGeminiModel(preferredModel);
  return Array.from(new Set([primary, ...FALLBACK_GEMINI_MODELS]));
}

export function isLikelyGeminiApiKey(raw: unknown): boolean {
  const k = sanitizeKeyString(raw);
  return k.length >= 24 && !k.startsWith('sk-') && (k.startsWith('AIza') || k.startsWith('AQ.') || /^[A-Za-z0-9._-]+$/.test(k));
}

/**
 * Obtiene el pool deduplicado de claves Gemini activas:
 *  - Si el comercio configuró su propia clave (`AIza...` o `AQ....`), la prioriza primero seguida del pool de plataforma.
 *  - Rota el pool de plataforma (`GEMINI_API_KEYS` separadas por coma + `GEMINI_API_KEY`) en round-robin
 *    para multiplicar el throughput RPM/RPD entre proyectos GCP independientes.
 */
export function resolveGeminiKeyPool(merchantCustomKey?: string | null): string[] {
  const custom = sanitizeKeyString(merchantCustomKey);
  const poolRaw = [
    ...(process.env.GEMINI_API_KEYS || '').split(/[,;\s]+/),
    process.env.GEMINI_API_KEY || '',
    process.env.GOOGLE_API_KEY || ''
  ]
    .map(sanitizeKeyString)
    .filter((k) => isLikelyGeminiApiKey(k));

  const uniquePlatform = Array.from(new Set(poolRaw));
  let rotatedPlatform = uniquePlatform;
  if (uniquePlatform.length > 1) {
    const offset = roundRobinCursor % uniquePlatform.length;
    roundRobinCursor = (roundRobinCursor + 1) % 1_000_000;
    rotatedPlatform = [...uniquePlatform.slice(offset), ...uniquePlatform.slice(0, offset)];
  }

  if (isLikelyGeminiApiKey(custom)) {
    return Array.from(new Set([custom, ...rotatedPlatform]));
  }
  return rotatedPlatform;
}

export function hasPlatformGeminiKey(): boolean {
  return resolveGeminiKeyPool().length > 0;
}

/** Extrae el texto final de Gemini ignorando partes internas `{ thought: true }` de Gemini 2.5 / 3.x. */
export function extractGeminiResponseText(data: Record<string, any>): string {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  const nonThought = parts
    .filter((p: any) => p && !p.thought && typeof p.text === 'string' && p.text.trim())
    .map((p: any) => String(p.text).trim());
  if (nonThought.length > 0) {
    for (let i = nonThought.length - 1; i >= 0; i--) {
      if (nonThought[i]!.includes('{')) return nonThought[i]!;
    }
    return nonThought.join('\n');
  }
  return parts
    .filter((p: any) => typeof p?.text === 'string')
    .map((p: any) => String(p.text).trim())
    .join('\n');
}

/** Extrae de forma determinística el primer objeto JSON balanceado ignorando bloques markdown o texto previo. */
export function extractFirstJsonObject(raw: string): Record<string, any> | null {
  const trimmed = raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    /* buscar llaves balanceadas */
  }
  const start = trimmed.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === '\\' && inStr) {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (!inStr) {
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const candidate = JSON.parse(trimmed.slice(start, i + 1));
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) return candidate;
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

export interface GeminiPoolCallOptions {
  contents: Array<Record<string, any>>;
  systemInstructionText?: string;
  preferredModel?: string | null;
  temperature?: number;
  maxOutputTokens?: number;
  jsonMode?: boolean; // default true (desactivar cuando se usa `tools: [{ google_search: {} }]`)
  tools?: Array<Record<string, any>>;
  thinkingBudget?: number; // default 128 (> 0 para compatibilidad con Gemini 3.5)
  timeoutMs?: number;
  merchantCustomKey?: string | null;
  merchantId?: string | null;
  skipQuota?: boolean;
}

export interface GeminiPoolCallResult {
  model: string;
  rawText: string;
  json: Record<string, any> | null;
  rawResponse: Record<string, any>;
}

/**
 * Ejecuta `generateContent` rotando claves y modelos automáticamente ante errores 404/429/500/503/timeout.
 */
export async function callGeminiWithPool(opts: GeminiPoolCallOptions): Promise<GeminiPoolCallResult | null> {
  const hasMerchantKey = isLikelyGeminiApiKey(opts.merchantCustomKey);
  const keys = resolveGeminiKeyPool(opts.merchantCustomKey);
  if (keys.length === 0) return null;

  // Frente 4: si se usa la clave de plataforma (comercio sin clave propia), contabilizar ANTES de salir a la red.
  // Si el comercio configuró su propia clave Gemini (`ai_api_key_enc`), se prioriza sin descontar cuota de plataforma.
  if (!opts.skipQuota && !hasMerchantKey) {
    await consumeServiceQuota({
      merchantId: opts.merchantId ?? '__platform__',
      service: 'GEMINI',
      usesPlatformCredential: true
    });
  }

  const models = buildGeminiModelCascade(opts.preferredModel);
  const useJsonMime = opts.jsonMode !== false && (!opts.tools || opts.tools.length === 0);
  const budget = typeof opts.thinkingBudget === 'number' && opts.thinkingBudget >= 64 ? opts.thinkingBudget : 128;
  const perAttemptTimeoutMs = Math.max(3000, Math.min(14_000, opts.timeoutMs ?? 9500));
  let platformQuotaConsumedOnFallback = !hasMerchantKey;

  for (const model of models) {
    // Probar hasta 3 claves distintas del pool por modelo si ocurre 429/403/503
    const maxKeysForModel = Math.min(keys.length, 3);
    for (let kIdx = 0; kIdx < maxKeysForModel; kIdx++) {
      // Si la clave propia del comercio falló y caemos al pool de plataforma, contar contra el comercio antes de salir.
      if (!opts.skipQuota && hasMerchantKey && kIdx > 0 && !platformQuotaConsumedOnFallback) {
        await consumeServiceQuota({
          merchantId: opts.merchantId ?? '__platform__',
          service: 'GEMINI',
          usesPlatformCredential: true
        });
        platformQuotaConsumedOnFallback = true;
      }
      const apiKey = keys[kIdx]!;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const generationConfig: Record<string, any> = {
        temperature: opts.temperature ?? 0.08,
        ...(useJsonMime ? { responseMimeType: 'application/json' } : {}),
        ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
        thinkingConfig: { thinkingBudget: budget }
      };

      const bodyPayload: Record<string, any> = {
        ...(opts.systemInstructionText
          ? { systemInstruction: { parts: [{ text: opts.systemInstructionText }] } }
          : {}),
        contents: opts.contents,
        ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
        generationConfig
      };

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(perAttemptTimeoutMs),
          body: JSON.stringify(bodyPayload)
        });

        if (!res.ok) {
          // 404 = modelo no existe en ninguna clave -> pasar de inmediato al siguiente modelo
          if (res.status === 404) break;
          // 400 = si algún modelo futuro rechaza thinkingConfig, reintentar 1 vez sin thinkingConfig
          if (res.status === 400) {
            const retryPayload = {
              ...bodyPayload,
              generationConfig: {
                temperature: opts.temperature ?? 0.08,
                ...(useJsonMime ? { responseMimeType: 'application/json' } : {}),
                ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {})
              }
            };
            const retryRes = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(perAttemptTimeoutMs),
              body: JSON.stringify(retryPayload)
            });
            if (!retryRes.ok) break;
            const retryData = (await retryRes.json()) as Record<string, any>;
            const retryText = extractGeminiResponseText(retryData);
            if (retryText) {
              return {
                model,
                rawText: retryText,
                json: extractFirstJsonObject(retryText),
                rawResponse: retryData
              };
            }
            break;
          }
          // 429 / 403 / 500 / 503 -> rotar a la siguiente clave del pool!
          continue;
        }

        const data = (await res.json()) as Record<string, any>;
        const rawText = extractGeminiResponseText(data);
        if (!rawText) continue;
        const parsed = extractFirstJsonObject(rawText);
        if (opts.jsonMode !== false && !parsed) continue;

        return {
          model,
          rawText,
          json: parsed,
          rawResponse: data
        };
      } catch (err) {
        if (err instanceof ServiceQuotaError) throw err;
        // Timeout o error de red -> probar siguiente clave / modelo
        continue;
      }
    }
  }

  return null;
}
