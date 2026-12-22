// Helpers de caché CDN Edge (Cache-Control + ETag 304) y caché compartida en Upstash Redis
// para absorber picos de 10,000+ usuarios simultáneos en rutas de lectura pública (catálogos, red de comercios, feeds).
import type { Request, Response } from 'express';
import { sha256Hex } from './crypto.js';
import { redisGetJson, redisSetJson, upstashRedisEnabled } from '../integrations/upstashRedis.js';

export interface EdgeCacheOptions {
  /** Cache-Control max-age en navegador (segundos). Default: 15. */
  maxAgeSec?: number;
  /** Cache-Control s-maxage en Vercel Edge CDN (segundos). Default: 30. */
  sMaxAgeSec?: number;
  /** stale-while-revalidate en CDN (segundos). Default: 120. */
  swrSec?: number;
  /** Si true, usa `private, no-cache` en vez de `public` (útil para feeds con token o autenticados, conservando ETag 304). */
  isPrivate?: boolean;
}

/** Calcula ETag débil determinístico y responde 304 Not Modified si el cliente ya tiene la misma versión. */
export function sendJsonWithEtag(
  req: Request,
  res: Response,
  payload: unknown,
  opts: EdgeCacheOptions = {}
): void {
  const json = JSON.stringify(payload);
  const etag = `W/"${sha256Hex(json).slice(0, 20)}"`;
  res.setHeader('ETag', etag);

  if (opts.isPrivate) {
    res.setHeader('Cache-Control', 'private, no-cache');
  } else {
    const maxAge = Math.max(0, Math.floor(opts.maxAgeSec ?? 15));
    const sMaxAge = Math.max(0, Math.floor(opts.sMaxAgeSec ?? 30));
    const swr = Math.max(0, Math.floor(opts.swrSec ?? 120));
    res.setHeader('Cache-Control', `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`);
    res.setHeader('Vary', 'Origin, Accept-Encoding');
  }

  const inm = req.headers['if-none-match'];
  if (typeof inm === 'string' && inm.split(',').map((s) => s.trim()).includes(etag)) {
    res.status(304).end();
    return;
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(json);
}

/**
 * Envuelve una carga pesada de lectura con caché compartida en Upstash Redis (fail-safe).
 * Cuando Upstash no está configurado (dev/test), ejecuta `loader()` directamente sin estado residual.
 */
export async function withRedisJsonCache<T>(
  cacheKey: string,
  ttlSec: number,
  loader: () => Promise<T>
): Promise<{ data: T; hit: boolean }> {
  if (upstashRedisEnabled()) {
    const cached = await redisGetJson<T>(cacheKey);
    if (cached !== null) {
      return { data: cached, hit: true };
    }
  }
  const data = await loader();
  if (upstashRedisEnabled()) {
    await redisSetJson(cacheKey, data, ttlSec).catch(() => {});
  }
  return { data, hit: false };
}

/** Ejecuta un mapeo asíncrono con concurrencia acotada (elimina bucles secuenciales N+1). */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        if (idx >= items.length) return;
        results[idx] = await fn(items[idx], idx);
      }
    })
  );
  return results;
}
