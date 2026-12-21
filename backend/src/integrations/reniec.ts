// Integración plug-and-play con proveedores peruanos de consulta RENIEC por DNI.
// Soporta Decolecta / apis.net.pe (default), apiperu.dev, Factiliza o endpoint personalizado.
// Se activa automáticamente al definir KUOTA_RENIEC_API_TOKEN (sin cambiar código).
// Incluye caché de 2 niveles (L1 memoria 24 h + L2 PostgreSQL 30 días) para ahorrar 50-80 % de créditos en serverless.
import { db } from '../db/client.js';

export type ReniecProvider = 'DECOLECTA' | 'APISNET' | 'APIPERU' | 'FACTILIZA' | 'CUSTOM';

export interface ReniecIdentity {
  dni: string;
  nombres: string;
  apellido_paterno: string;
  apellido_materno: string;
  full_name: string;
  verification_digit: string | null;
  source: ReniecProvider;
  verified: true;
  cached?: boolean;
}

export class ReniecError extends Error {
  constructor(
    readonly status: number,
    readonly code: 'DNI_INVALID' | 'DNI_NOT_FOUND' | 'RENIEC_UNAVAILABLE' | 'RENIEC_NOT_CONFIGURED',
    message: string
  ) {
    super(message);
    this.name = 'ReniecError';
  }
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 2000;
const TIMEOUT_MS = 8_000;

const cache = new Map<string, { value: ReniecIdentity; expiresAt: number }>();

export function clearReniecCache(): void {
  cache.clear();
}

function dbCacheTtlMs(): number {
  const days = Number(process.env.KUOTA_RENIEC_CACHE_DAYS);
  const safeDays = Number.isFinite(days) && days >= 1 ? Math.min(180, days) : 30;
  return safeDays * 24 * 60 * 60 * 1000;
}

async function readReniecDbCache(dni: string): Promise<ReniecIdentity | null> {
  try {
    const row = (await db.get<{
      dni: string;
      nombres: string;
      apellido_paterno: string;
      apellido_materno: string;
      full_name: string;
      verification_digit: string | null;
      source: string;
      expires_at: string;
    }>('SELECT dni, nombres, apellido_paterno, apellido_materno, full_name, verification_digit, source, expires_at FROM public.reniec_identity_cache WHERE dni = ?', dni)) ?? null;
    if (!row) return null;
    if (Date.parse(row.expires_at) <= Date.now()) return null;
    return {
      dni: row.dni,
      nombres: row.nombres,
      apellido_paterno: row.apellido_paterno,
      apellido_materno: row.apellido_materno,
      full_name: row.full_name,
      verification_digit: row.verification_digit,
      source: (row.source as ReniecProvider) || 'DECOLECTA',
      verified: true,
      cached: true
    };
  } catch {
    return null;
  }
}

async function writeReniecDbCache(identity: ReniecIdentity): Promise<void> {
  try {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + dbCacheTtlMs()).toISOString();
    await db.run(
      `INSERT INTO public.reniec_identity_cache
         (dni, nombres, apellido_paterno, apellido_materno, full_name, verification_digit, source, cached_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (dni) DO UPDATE SET
         nombres = excluded.nombres,
         apellido_paterno = excluded.apellido_paterno,
         apellido_materno = excluded.apellido_materno,
         full_name = excluded.full_name,
         verification_digit = excluded.verification_digit,
         source = excluded.source,
         cached_at = excluded.cached_at,
         expires_at = excluded.expires_at`,
      identity.dni,
      identity.nombres,
      identity.apellido_paterno,
      identity.apellido_materno,
      identity.full_name,
      identity.verification_digit,
      identity.source,
      now.toISOString(),
      expiresAt
    );
  } catch {
    /* silencioso si la BD no está inicializada en pruebas unitarias aisladas */
  }
}

export function reniecEnabled(): boolean {
  return Boolean((process.env.KUOTA_RENIEC_API_TOKEN || '').trim());
}

export function reniecProviderName(): ReniecProvider | null {
  if (!reniecEnabled()) return null;
  const raw = (process.env.KUOTA_RENIEC_PROVIDER || '').trim().toUpperCase();
  if (raw === 'APIPERU' || raw === 'APIPERU.DEV') return 'APIPERU';
  if (raw === 'FACTILIZA') return 'FACTILIZA';
  if (raw === 'APISNET' || raw === 'APIS.NET.PE') return 'APISNET';
  if (raw === 'CUSTOM') return 'CUSTOM';
  if (raw === 'DECOLECTA') return 'DECOLECTA';
  const customUrl = (process.env.KUOTA_RENIEC_API_URL || '').trim();
  if (customUrl) {
    if (/apiperu\.dev/i.test(customUrl)) return 'APIPERU';
    if (/factiliza\.com/i.test(customUrl)) return 'FACTILIZA';
    if (/apis\.net\.pe/i.test(customUrl)) return 'APISNET';
    if (/decolecta\.com/i.test(customUrl)) return 'DECOLECTA';
    return 'CUSTOM';
  }
  return 'DECOLECTA';
}

function cleanNamePart(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().toUpperCase() : '';
}

/**
 * Normaliza la respuesta JSON de los principales proveedores peruanos de RENIEC:
 * - Decolecta:  { first_name, first_last_name, second_last_name, full_name, document_number }
 * - apis.net.pe:{ nombres, apellidoPaterno, apellidoMaterno, nombreCompleto, numeroDocumento, digitoVerificador }
 * - apiperu.dev:{ success, data: { numero, nombre_completo, nombres, apellido_paterno, apellido_materno, codigo_verificacion } }
 * - Factiliza:  { status, data: { numero, nombres, apellido_paterno, apellido_materno, nombre_completo } }
 */
export function parseReniecProviderPayload(
  dni: string,
  payload: unknown,
  provider: ReniecProvider
): ReniecIdentity | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, any>;
  if (root.success === false) return null;
  const d: Record<string, any> =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data) ? root.data : root;

  const nombres = cleanNamePart(d.nombres ?? d.first_name ?? d.names);
  const apPat = cleanNamePart(d.apellido_paterno ?? d.apellidoPaterno ?? d.first_last_name ?? d.paternal_surname);
  const apMat = cleanNamePart(d.apellido_materno ?? d.apellidoMaterno ?? d.second_last_name ?? d.maternal_surname);

  const combined = [nombres, apPat, apMat].filter(Boolean).join(' ').trim();
  const fullName = cleanNamePart(
    d.nombre_completo ?? d.nombreCompleto ?? d.full_name ?? d.nombre
  ) || combined;

  if (!fullName || fullName.length < 3) return null;

  const verRaw = d.digitoVerificador ?? d.codigo_verificacion ?? d.verification_digit ?? d.cui;
  const verificationDigit =
    verRaw !== undefined && verRaw !== null && String(verRaw).trim() !== ''
      ? String(verRaw).trim().slice(0, 4)
      : null;

  return {
    dni,
    nombres: nombres || fullName.split(' ')[0] || '',
    apellido_paterno: apPat,
    apellido_materno: apMat,
    full_name: fullName,
    verification_digit: verificationDigit,
    source: provider,
    verified: true
  };
}

/** Compara si dos nombres peruanos (OCR vs RENIEC) coinciden razonablemente (al menos 2 tokens o apellido paterno + nombre). */
export function namesMatchReniec(ocrName: string | null | undefined, officialName: string): boolean {
  if (!ocrName || !officialName) return false;
  const norm = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
  const a = new Set(norm(ocrName));
  const b = norm(officialName);
  if (a.size === 0 || b.length === 0) return false;
  const hits = b.filter((tok) => a.has(tok)).length;
  return hits >= Math.min(2, b.length);
}

function buildProviderRequest(dni: string, provider: ReniecProvider, token: string): {
  url: string;
  init: RequestInit;
} {
  const customUrl = (process.env.KUOTA_RENIEC_API_URL || '').trim();
  const baseHeaders: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`
  };

  if (customUrl) {
    if (provider === 'APIPERU') {
      return {
        url: customUrl,
        init: {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ dni })
        }
      };
    }
    const url = customUrl.includes('{dni}')
      ? customUrl.replace(/\{dni\}/g, encodeURIComponent(dni))
      : `${customUrl}${customUrl.includes('?') ? '&' : '?'}numero=${encodeURIComponent(dni)}`;
    return { url, init: { method: 'GET', headers: baseHeaders } };
  }

  switch (provider) {
    case 'APIPERU':
      return {
        url: 'https://apiperu.dev/api/dni',
        init: {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ dni })
        }
      };
    case 'FACTILIZA':
      return {
        url: `https://api.factiliza.com/v1/dni/info/${encodeURIComponent(dni)}`,
        init: { method: 'GET', headers: baseHeaders }
      };
    case 'APISNET':
      return {
        url: `https://api.apis.net.pe/v2/reniec/dni?numero=${encodeURIComponent(dni)}`,
        init: { method: 'GET', headers: baseHeaders }
      };
    case 'DECOLECTA':
    default:
      return {
        url: `https://api.decolecta.com/v1/reniec/dni?numero=${encodeURIComponent(dni)}`,
        init: { method: 'GET', headers: baseHeaders }
      };
  }
}

/**
 * Consulta un DNI peruano de 8 dígitos contra el proveedor RENIEC configurado.
 */
export async function lookupReniecDni(rawDni: string): Promise<ReniecIdentity> {
  const dni = String(rawDni || '').replace(/\D/g, '');
  if (!/^\d{8}$/.test(dni)) {
    throw new ReniecError(422, 'DNI_INVALID', 'El DNI debe tener exactamente 8 dígitos numéricos.');
  }

  const cached = cache.get(dni);
  if (cached && cached.expiresAt > Date.now()) {
    return { ...cached.value, cached: true };
  }
  if (cached) cache.delete(dni);

  const dbCached = await readReniecDbCache(dni);
  if (dbCached) {
    cache.set(dni, { value: dbCached, expiresAt: Date.now() + CACHE_TTL_MS });
    return dbCached;
  }

  const token = (process.env.KUOTA_RENIEC_API_TOKEN || '').trim();
  const provider = reniecProviderName();
  if (!token || !provider) {
    throw new ReniecError(503, 'RENIEC_NOT_CONFIGURED', 'Consulta RENIEC en vivo aún no configurada.');
  }

  const { url, init } = buildProviderRequest(dni, provider, token);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    if (res.status === 404 || res.status === 422) {
      throw new ReniecError(404, 'DNI_NOT_FOUND', 'No encontramos ese DNI en el padrón RENIEC.');
    }
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      throw new ReniecError(502, 'RENIEC_UNAVAILABLE', `El proveedor RENIEC respondió HTTP ${res.status}.`);
    }
    const parsed = parseReniecProviderPayload(dni, json, provider);
    if (!parsed) {
      throw new ReniecError(404, 'DNI_NOT_FOUND', 'No encontramos datos oficiales para ese DNI.');
    }

    if (cache.size >= CACHE_MAX) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
    cache.set(dni, { value: parsed, expiresAt: Date.now() + CACHE_TTL_MS });
    await writeReniecDbCache(parsed);
    return parsed;
  } catch (err) {
    if (err instanceof ReniecError) throw err;
    throw new ReniecError(
      502,
      'RENIEC_UNAVAILABLE',
      `No se pudo consultar RENIEC: ${(err as Error).name === 'AbortError' ? 'tiempo agotado' : (err as Error).message}`
    );
  } finally {
    clearTimeout(timer);
  }
}
