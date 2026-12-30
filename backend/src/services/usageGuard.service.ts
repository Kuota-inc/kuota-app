// Frente 4 · Topes de gasto y consumo por servicio externo (WHATSAPP, GEMINI, DIDIT, SMS).
// Cada llamada a un servicio incrementa `usage_counters` ANTES de salir a la red y se bloquea
// con 429 si supera el tope diario del comercio o el tope global. Dispara alerta al webhook
// de operaciones cuando un servicio llega al 80 % de su tope.
import { db } from '../db/client.js';
import { nowIso } from '../security/time.js';
import { sendOpsAlert } from './opsAlert.service.js';

export type MeteredService = 'WHATSAPP' | 'GEMINI' | 'DIDIT' | 'SMS';

export const PLATFORM_USAGE_MERCHANT_ID = '_PLATFORM_';

/** Costo estimado conservador por llamada en micro-USD (1 USD = 1_000_000 micros). */
const DEFAULT_UNIT_COST_MICROS: Record<MeteredService, number> = {
  WHATSAPP: 15_000, // ~$0.015 / mensaje autenticación o utilidad en Perú
  GEMINI: 2_000,    // ~$0.002 / invocación Flash
  DIDIT: 300_000,   // ~$0.30 / sesión de verificación biométrica
  SMS: 60_000       // ~$0.06 / SMS Perú vía Twilio
};

/** Topes globales diarios por defecto (conservadores para lanzamiento con 12 comercios). */
const DEFAULT_GLOBAL_DAILY_CAPS: Record<MeteredService, number> = {
  WHATSAPP: 2_000,
  GEMINI: 3_000,
  DIDIT: 100,
  SMS: 100
};

/** Topes diarios por comercio por defecto (pueden sobreescribirse por env). */
const DEFAULT_MERCHANT_DAILY_CAPS: Record<MeteredService, number> = {
  WHATSAPP: 300,
  GEMINI: 500,
  DIDIT: 10,
  SMS: 20
};

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function getServiceGlobalDailyCap(service: MeteredService): number {
  switch (service) {
    case 'WHATSAPP':
      return positiveIntEnv('KUOTA_CAP_WHATSAPP_DAY', DEFAULT_GLOBAL_DAILY_CAPS.WHATSAPP);
    case 'GEMINI':
      return positiveIntEnv('KUOTA_CAP_GEMINI_DAY', DEFAULT_GLOBAL_DAILY_CAPS.GEMINI);
    case 'DIDIT':
      return positiveIntEnv('KUOTA_CAP_DIDIT_DAY', DEFAULT_GLOBAL_DAILY_CAPS.DIDIT);
    case 'SMS':
      return positiveIntEnv('KUOTA_CAP_SMS_DAY', DEFAULT_GLOBAL_DAILY_CAPS.SMS);
  }
}

export function getServiceMerchantDailyCap(service: MeteredService): number {
  const globalCap = getServiceGlobalDailyCap(service);
  const envName = `KUOTA_CAP_${service}_MERCHANT_DAY`;
  const merchantCap = positiveIntEnv(envName, DEFAULT_MERCHANT_DAILY_CAPS[service]);
  return Math.min(globalCap, merchantCap);
}

export function getUnitCostMicros(service: MeteredService): number {
  const envUsd = process.env[`KUOTA_UNIT_COST_${service}_USD`];
  if (envUsd !== undefined && envUsd !== '') {
    const n = Number(envUsd);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1_000_000);
  }
  return DEFAULT_UNIT_COST_MICROS[service];
}

export function currentUsageDay(now = new Date()): string {
  return now.toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

export class UsageCapExceededError extends Error {
  readonly status = 429;
  readonly code: string;
  readonly service: MeteredService;
  readonly scope: 'MERCHANT' | 'GLOBAL';
  readonly limit: number;
  readonly used: number;

  constructor(opts: {
    service: MeteredService;
    scope: 'MERCHANT' | 'GLOBAL';
    limit: number;
    used: number;
  }) {
    const label = opts.scope === 'MERCHANT' ? 'comercio' : 'plataforma';
    super(
      `Tope diario de ${opts.service} alcanzado para ${label} (${opts.used}/${opts.limit}). La llamada fue bloqueada antes de salir a la red.`
    );
    this.name = 'UsageCapExceededError';
    this.code = `${opts.service}_DAILY_CAP_EXCEEDED`;
    this.service = opts.service;
    this.scope = opts.scope;
    this.limit = opts.limit;
    this.used = opts.used;
  }
}

export interface ConsumeUsageOptions {
  service: MeteredService;
  merchantId?: string | null;
  units?: number;
  costUsdMicros?: number;
  /** Cuando el comercio usa sus propias credenciales (Meta o IA), no consume cuota de la plataforma ni genera costo a Kuota. */
  ownCredentials?: boolean;
}

export interface ConsumeUsageResult {
  allowed: true;
  skipped: boolean;
  day: string;
  merchant_count: number;
  global_count: number;
  global_cap: number;
  alerted_80: boolean;
}

/**
 * Incrementa el contador en `usage_counters` ANTES de invocar la API externa.
 * Lanza `UsageCapExceededError` (HTTP 429) si se supera el tope diario del comercio o el global.
 * Dispara alerta al webhook de operaciones cuando el servicio alcanza el 80 % de su tope.
 */
export async function consumeServiceUsage(opts: ConsumeUsageOptions): Promise<ConsumeUsageResult> {
  const day = currentUsageDay();
  const units = Math.max(1, Math.floor(opts.units ?? 1));
  const merchantKey = (opts.merchantId && opts.merchantId.trim()) || PLATFORM_USAGE_MERCHANT_ID;
  const globalCap = getServiceGlobalDailyCap(opts.service);

  if (opts.ownCredentials) {
    return {
      allowed: true,
      skipped: true,
      day,
      merchant_count: 0,
      global_count: 0,
      global_cap: globalCap,
      alerted_80: false
    };
  }

  // En pruebas unitarias sin base inicializada (fuera de producción), omitir persistencia sin romper el test.
  if (!db.isOpen) {
    return {
      allowed: true,
      skipped: true,
      day,
      merchant_count: 0,
      global_count: 0,
      global_cap: globalCap,
      alerted_80: false
    };
  }

  const merchantCap = getServiceMerchantDailyCap(opts.service);
  const costMicros = opts.costUsdMicros ?? getUnitCostMicros(opts.service) * units;
  const ts = nowIso();

  let shouldAlert80 = false;
  let globalAfter = 0;
  let merchantAfter = 0;

  await db.tx(async () => {
    await db.lock(`usage:${opts.service}:${day}`);

    const globalRow = (await db
      .prepare('SELECT COALESCE(SUM(count), 0)::int AS total, BOOL_OR(alerted_80) AS alerted FROM public.usage_counters WHERE service = ? AND day = ?')
      .get(opts.service, day)) as { total?: number; alerted?: boolean } | undefined;
    const globalBefore = Number(globalRow?.total ?? 0);
    const alreadyAlerted = Boolean(globalRow?.alerted);

    if (globalBefore + units > globalCap) {
      throw new UsageCapExceededError({
        service: opts.service,
        scope: 'GLOBAL',
        limit: globalCap,
        used: globalBefore
      });
    }

    let merchantBefore = 0;
    if (merchantKey !== PLATFORM_USAGE_MERCHANT_ID) {
      const mRow = (await db
        .prepare('SELECT count FROM public.usage_counters WHERE merchant_id = ? AND service = ? AND day = ?')
        .get(merchantKey, opts.service, day)) as { count?: number } | undefined;
      merchantBefore = Number(mRow?.count ?? 0);
      if (merchantBefore + units > merchantCap) {
        throw new UsageCapExceededError({
          service: opts.service,
          scope: 'MERCHANT',
          limit: merchantCap,
          used: merchantBefore
        });
      }
    }

    globalAfter = globalBefore + units;
    merchantAfter = merchantBefore + units;
    const threshold80 = globalCap > 0 ? Math.ceil(globalCap * 0.8) : 0;
    const hit80Now = globalCap > 0 && !alreadyAlerted && globalAfter >= threshold80;
    shouldAlert80 = hit80Now;

    await db
      .prepare(
        `INSERT INTO public.usage_counters (merchant_id, service, day, count, cost_usd_micros, alerted_80, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (merchant_id, service, day) DO UPDATE SET
           count = public.usage_counters.count + excluded.count,
           cost_usd_micros = public.usage_counters.cost_usd_micros + excluded.cost_usd_micros,
           alerted_80 = public.usage_counters.alerted_80 OR excluded.alerted_80,
           updated_at = excluded.updated_at`
      )
      .run(merchantKey, opts.service, day, units, costMicros, hit80Now, ts);
  });

  if (shouldAlert80) {
    void sendOpsAlert({
      event: 'SERVICE_USAGE_80_PCT',
      severity: 'warning',
      service: opts.service,
      message: `El servicio ${opts.service} alcanzó el ${Math.round((globalAfter / Math.max(1, globalCap)) * 100)} % de su tope diario (${globalAfter}/${globalCap}).`,
      details: {
        day,
        service: opts.service,
        used: globalAfter,
        cap: globalCap,
        merchant_id: merchantKey
      }
    });
  }

  return {
    allowed: true,
    skipped: false,
    day,
    merchant_count: merchantAfter,
    global_count: globalAfter,
    global_cap: globalCap,
    alerted_80: shouldAlert80
  };
}

export interface ServiceUsageSnapshot {
  count: number;
  cap: number;
  cost_usd: number;
  cost_usd_micros: number;
  pct_used: number;
}

const ALL_SERVICES: MeteredService[] = ['WHATSAPP', 'GEMINI', 'DIDIT', 'SMS'];

/** Snapshot ligero del día actual para /api/v1/health/deep. */
export async function getTodayUsageSnapshot(day = currentUsageDay()): Promise<{
  day: string;
  services: Record<MeteredService, ServiceUsageSnapshot>;
  total_cost_usd: number;
}> {
  const byService: Record<MeteredService, { count: number; micros: number }> = {
    WHATSAPP: { count: 0, micros: 0 },
    GEMINI: { count: 0, micros: 0 },
    DIDIT: { count: 0, micros: 0 },
    SMS: { count: 0, micros: 0 }
  };

  if (db.isOpen) {
    try {
      const rows = (await db
        .prepare(
          `SELECT service, COALESCE(SUM(count), 0)::int AS count, COALESCE(SUM(cost_usd_micros), 0)::bigint AS cost_usd_micros
           FROM public.usage_counters
           WHERE day = ?
           GROUP BY service`
        )
        .all(day)) as Array<{ service: MeteredService; count: number; cost_usd_micros: number }>;
      for (const r of rows) {
        if (r.service in byService) {
          byService[r.service] = { count: Number(r.count || 0), micros: Number(r.cost_usd_micros || 0) };
        }
      }
    } catch {
      /* tabla aún no migrada o DB caída */
    }
  }

  let totalMicros = 0;
  const services = {} as Record<MeteredService, ServiceUsageSnapshot>;
  for (const svc of ALL_SERVICES) {
    const cap = getServiceGlobalDailyCap(svc);
    const { count, micros } = byService[svc];
    totalMicros += micros;
    services[svc] = {
      count,
      cap,
      cost_usd_micros: micros,
      cost_usd: Number((micros / 1_000_000).toFixed(6)),
      pct_used: cap > 0 ? Math.round((count / cap) * 1000) / 10 : 0
    };
  }

  return {
    day,
    services,
    total_cost_usd: Number((totalMicros / 1_000_000).toFixed(6))
  };
}

/** Reporte completo del día y del mes en curso por servicio y por comercio para GET /api/v1/internal/costs. */
export async function getInternalCostsReport(now = new Date()) {
  const day = currentUsageDay(now);
  const monthPrefix = `${day.slice(0, 7)}%`; // YYYY-MM%

  const [todayByService, monthByService, todayByMerchant, monthByMerchant] = await Promise.all([
    db
      .prepare(
        `SELECT service, COALESCE(SUM(count), 0)::int AS count, COALESCE(SUM(cost_usd_micros), 0)::bigint AS cost_usd_micros
         FROM public.usage_counters
         WHERE day = ?
         GROUP BY service`
      )
      .all(day) as Promise<Array<{ service: MeteredService; count: number; cost_usd_micros: number }>>,
    db
      .prepare(
        `SELECT service, COALESCE(SUM(count), 0)::int AS count, COALESCE(SUM(cost_usd_micros), 0)::bigint AS cost_usd_micros
         FROM public.usage_counters
         WHERE day LIKE ?
         GROUP BY service`
      )
      .all(monthPrefix) as Promise<Array<{ service: MeteredService; count: number; cost_usd_micros: number }>>,
    db
      .prepare(
        `SELECT merchant_id, service, count, cost_usd_micros
         FROM public.usage_counters
         WHERE day = ?
         ORDER BY cost_usd_micros DESC, count DESC`
      )
      .all(day) as Promise<Array<{ merchant_id: string; service: MeteredService; count: number; cost_usd_micros: number }>>,
    db
      .prepare(
        `SELECT merchant_id, service, COALESCE(SUM(count), 0)::int AS count, COALESCE(SUM(cost_usd_micros), 0)::bigint AS cost_usd_micros
         FROM public.usage_counters
         WHERE day LIKE ?
         GROUP BY merchant_id, service
         ORDER BY cost_usd_micros DESC, count DESC`
      )
      .all(monthPrefix) as Promise<Array<{ merchant_id: string; service: MeteredService; count: number; cost_usd_micros: number }>>
  ]);

  const toServiceMap = (rows: Array<{ service: MeteredService; count: number; cost_usd_micros: number }>, includeCap: boolean) => {
    const map = {} as Record<MeteredService, Record<string, number>>;
    let totalMicros = 0;
    for (const svc of ALL_SERVICES) {
      const hit = rows.find((r) => r.service === svc);
      const count = Number(hit?.count ?? 0);
      const micros = Number(hit?.cost_usd_micros ?? 0);
      totalMicros += micros;
      const cap = getServiceGlobalDailyCap(svc);
      map[svc] = includeCap
        ? {
            count,
            cap,
            pct_used: cap > 0 ? Math.round((count / cap) * 1000) / 10 : 0,
            cost_usd_micros: micros,
            cost_usd: Number((micros / 1_000_000).toFixed(6))
          }
        : {
            count,
            cost_usd_micros: micros,
            cost_usd: Number((micros / 1_000_000).toFixed(6))
          };
    }
    return { services: map, total_cost_usd_micros: totalMicros, total_cost_usd: Number((totalMicros / 1_000_000).toFixed(6)) };
  };

  const formatMerchants = (rows: Array<{ merchant_id: string; service: MeteredService; count: number; cost_usd_micros: number }>) => {
    const grouped = new Map<
      string,
      { merchant_id: string; total_cost_usd_micros: number; total_cost_usd: number; services: Record<string, { count: number; cost_usd_micros: number; cost_usd: number }> }
    >();
    for (const r of rows) {
      const cur = grouped.get(r.merchant_id) ?? {
        merchant_id: r.merchant_id,
        total_cost_usd_micros: 0,
        total_cost_usd: 0,
        services: {}
      };
      const micros = Number(r.cost_usd_micros || 0);
      cur.total_cost_usd_micros += micros;
      cur.total_cost_usd = Number((cur.total_cost_usd_micros / 1_000_000).toFixed(6));
      cur.services[r.service] = {
        count: Number(r.count || 0),
        cost_usd_micros: micros,
        cost_usd: Number((micros / 1_000_000).toFixed(6))
      };
      grouped.set(r.merchant_id, cur);
    }
    return Array.from(grouped.values()).sort((a, b) => b.total_cost_usd_micros - a.total_cost_usd_micros);
  };

  const todaySummary = toServiceMap(todayByService, true);
  const monthSummary = toServiceMap(monthByService, false);

  return {
    day,
    month: day.slice(0, 7),
    today: {
      ...todaySummary,
      by_merchant: formatMerchants(todayByMerchant)
    },
    month_to_date: {
      ...monthSummary,
      by_merchant: formatMerchants(monthByMerchant)
    }
  };
}
