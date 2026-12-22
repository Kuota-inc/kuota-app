// Cliente ligero sin dependencias para Upstash Redis REST API.
// Permite mover el rate limiting y la difusión ligera de eventos fuera de PostgreSQL
// cuando Kuota escala a 5,000+ comercios en Vercel Serverless / Fluid Compute.
// Si UPSTASH_REDIS_REST_URL o UPSTASH_REDIS_REST_TOKEN no están configurados, o ante error de red,
// todas las operaciones degradan limpiamente para que el backend use su respaldo en PostgreSQL.

const RATE_LIMIT_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1]))
  return {current, tonumber(ARGV[1])}
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl < 0 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1]))
  pttl = tonumber(ARGV[1])
end
return {current, pttl}
`;

function getRedisConfig(): { url: string; token: string } | null {
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').trim().replace(/\/+$/, '');
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '').trim();
  if (!url || !token) return null;
  return { url, token };
}

export function upstashRedisEnabled(): boolean {
  return getRedisConfig() !== null;
}

async function upstashCommand<T = unknown>(command: (string | number)[], timeoutMs = 1500): Promise<T | null> {
  const cfg = getRedisConfig();
  if (!cfg) return null;
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as { result?: T; error?: string } | null;
    if (!json || json.error) return null;
    return (json.result ?? null) as T | null;
  } catch {
    return null;
  }
}

async function upstashPipeline(commands: (string | number)[][], timeoutMs = 1500): Promise<boolean> {
  const cfg = getRedisConfig();
  if (!cfg) return false;
  try {
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(timeoutMs)
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Incremento atómico de ventana fija en Redis (1 solo round-trip HTTPS). Devuelve null si falla para fallback a PG. */
export async function redisRateLimitIncrement(
  key: string,
  windowMs: number
): Promise<{ count: number; ttlMs: number } | null> {
  const fullKey = `kuota:rl:${key}`;
  const result = await upstashCommand<[number, number]>(['EVAL', RATE_LIMIT_LUA, 1, fullKey, Math.max(1000, windowMs)]);
  if (!Array.isArray(result) || result.length < 2) return null;
  const count = Number(result[0]);
  const ttlMs = Number(result[1]);
  if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) return null;
  return { count, ttlMs: Math.max(1000, ttlMs) };
}

/** Lee un valor JSON desde Upstash Redis (fail-safe: devuelve null si no existe o hay error de red). */
export async function redisGetJson<T = unknown>(key: string, timeoutMs = 1200): Promise<T | null> {
  const raw = await upstashCommand<string | null>(['GET', key], timeoutMs);
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Guarda un valor JSON con TTL en segundos en Upstash Redis (EX). */
export async function redisSetJson(key: string, value: unknown, ttlSec: number, timeoutMs = 1200): Promise<boolean> {
  const safeTtl = Math.max(1, Math.floor(ttlSec));
  const res = await upstashCommand<string>(['SET', key, JSON.stringify(value), 'EX', safeTtl], timeoutMs);
  return res === 'OK';
}

/** Elimina una o más claves en Upstash Redis. */
export async function redisDel(...keys: string[]): Promise<boolean> {
  const clean = keys.filter(Boolean);
  if (clean.length === 0) return false;
  const res = await upstashCommand<number>(['DEL', ...clean], 1200);
  return typeof res === 'number';
}

/** Obtiene y/o incrementa un contador de versión/época para invalidación O(1) de sesiones/caché. */
export async function redisGetString(key: string, timeoutMs = 1200): Promise<string | null> {
  const raw = await upstashCommand<string | number | null>(['GET', key], timeoutMs);
  return raw === null || raw === undefined ? null : String(raw);
}

export async function redisIncr(key: string, ttlSec?: number, timeoutMs = 1200): Promise<number | null> {
  if (ttlSec && ttlSec > 0) {
    const ok = await upstashPipeline(
      [
        ['INCR', key],
        ['EXPIRE', key, Math.max(60, Math.floor(ttlSec))]
      ],
      timeoutMs
    );
    return ok ? 1 : null;
  }
  const res = await upstashCommand<number>(['INCR', key], timeoutMs);
  return typeof res === 'number' ? res : null;
}

/** Publica un sobre de evento en un buffer circular por comercio en Upstash Redis (sin sockets persistentes). */
export async function redisPublishRealtimeEvent(merchantId: string, rawEnvelope: string): Promise<boolean> {
  if (!merchantId || !rawEnvelope) return false;
  const listKey = `kuota:rt:${merchantId}`;
  return upstashPipeline([
    ['LPUSH', listKey, rawEnvelope],
    ['LTRIM', listKey, 0, 49],
    ['EXPIRE', listKey, 120]
  ]);
}

/** Health check ligero para /api/v1/health/deep. */
export async function redisPing(): Promise<{ configured: boolean; ok: boolean; latency_ms?: number }> {
  if (!upstashRedisEnabled()) return { configured: false, ok: false };
  const t0 = Date.now();
  const pong = await upstashCommand<string>(['PING'], 2000);
  return {
    configured: true,
    ok: pong === 'PONG',
    latency_ms: Date.now() - t0
  };
}
