// Frente 2 · Guardia de envíos OTP sobre `otp_send_log`:
//   - 60 segundos entre envíos al mismo teléfono
//   - Máximo 5 por hora por teléfono (el intento 6 responde 429)
//   - Máximo 10 por día por teléfono
//   - Tope global diario configurable (KUOTA_OTP_GLOBAL_DAILY_CAP, por defecto 2,000)
//   - Presupuesto diario de SMS (KUOTA_SMS_DAILY_BUDGET_USD, por defecto 5 USD) con alerta
import { db as coreDb } from '../db/client.js';
import { randomId } from '../security/crypto.js';
import { limaDayStart, nowIso } from '../security/time.js';
import { DEFAULT_UNIT_COST_MICROS, getSmsDailyBudgetMicros, sendOpsAlertWebhook } from './usageCaps.service.js';

export interface OtpRateCheckResult {
  allowed: boolean;
  status?: number;
  code?: string;
  message?: string;
  retryAfterSec?: number;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function getOtpGlobalDailyCap(): number {
  return intEnv('KUOTA_OTP_GLOBAL_DAILY_CAP', 2000);
}

export function getOtpCooldownSeconds(): number {
  return intEnv('KUOTA_OTP_COOLDOWN_SEC', 60);
}

/** Verifica topes de envío OTP en `otp_send_log` antes de generar o despachar el código. */
export async function checkOtpSendAllowed(phoneE164: string): Promise<OtpRateCheckResult> {
  const nowMs = Date.now();
  const cooldownSec = getOtpCooldownSeconds();
  const hourAgoIso = new Date(nowMs - 60 * 60_000).toISOString();
  const dayStartIso = limaDayStart(new Date(nowMs)).toISOString();
  const globalCap = getOtpGlobalDailyCap();

  // 1. Tope global diario
  const globalRow = (await coreDb
    .prepare('SELECT count(*)::int AS n FROM public.otp_send_log WHERE created_at >= ?')
    .get(dayStartIso)) as { n?: number } | undefined;
  if (Number(globalRow?.n ?? 0) >= globalCap) {
    void sendOpsAlertWebhook('OTP_GLOBAL_DAILY_CAP_REACHED', {
      count: Number(globalRow?.n ?? 0),
      cap: globalCap
    });
    return {
      allowed: false,
      status: 429,
      code: 'OTP_GLOBAL_DAILY_CAP',
      message: 'Llegamos al límite diario de códigos de verificación. Intenta nuevamente mañana.'
    };
  }

  // 2. Tope por teléfono: 5 por hora
  const hourRow = (await coreDb
    .prepare('SELECT count(*)::int AS n FROM public.otp_send_log WHERE phone = ? AND created_at >= ?')
    .get(phoneE164, hourAgoIso)) as { n?: number } | undefined;
  if (Number(hourRow?.n ?? 0) >= 5) {
    return {
      allowed: false,
      status: 429,
      code: 'OTP_HOURLY_LIMIT',
      message: 'Alcanzaste el máximo de 5 códigos por hora para este celular. Espera una hora para volver a intentarlo.'
    };
  }

  // 3. Tope por teléfono: 10 por día
  const dayRow = (await coreDb
    .prepare('SELECT count(*)::int AS n FROM public.otp_send_log WHERE phone = ? AND created_at >= ?')
    .get(phoneE164, dayStartIso)) as { n?: number } | undefined;
  if (Number(dayRow?.n ?? 0) >= 10) {
    return {
      allowed: false,
      status: 429,
      code: 'OTP_DAILY_LIMIT',
      message: 'Alcanzaste el máximo de 10 códigos por día para este celular. Intenta nuevamente mañana.'
    };
  }

  // 4. Cooldown de 60 segundos entre envíos al mismo teléfono
  if (cooldownSec > 0) {
    const latest = (await coreDb
      .prepare('SELECT created_at FROM public.otp_send_log WHERE phone = ? ORDER BY created_at DESC LIMIT 1')
      .get(phoneE164)) as { created_at?: string } | undefined;
    if (latest?.created_at) {
      const elapsedSec = Math.floor((nowMs - new Date(latest.created_at).getTime()) / 1000);
      if (elapsedSec >= 0 && elapsedSec < cooldownSec) {
        const waitSec = cooldownSec - elapsedSec;
        return {
          allowed: false,
          status: 429,
          code: 'OTP_COOLDOWN',
          message: `Espera ${waitSec} segundos antes de solicitar otro código para este celular.`,
          retryAfterSec: waitSec
        };
      }
    }
  }

  return { allowed: true };
}

/** Verifica si el presupuesto diario de SMS (en otp_send_log) se alcanzó. */
export async function checkSmsDailyBudgetAvailable(unitCostMicros = DEFAULT_UNIT_COST_MICROS.SMS): Promise<{
  allowed: boolean;
  spentMicros: number;
  budgetMicros: number;
}> {
  const budgetMicros = getSmsDailyBudgetMicros();
  const dayStartIso = limaDayStart().toISOString();
  const row = (await coreDb
    .prepare(
      `SELECT coalesce(sum(cost_usd_micros), 0)::bigint AS spent
       FROM public.otp_send_log
       WHERE provider = 'TWILIO_SMS' AND delivered = TRUE AND created_at >= ?`
    )
    .get(dayStartIso)) as { spent?: string | number } | undefined;
  const spentMicros = Number(row?.spent ?? 0);
  if (spentMicros + unitCostMicros > budgetMicros) {
    void sendOpsAlertWebhook('SMS_DAILY_BUDGET_EXCEEDED', {
      spent_usd_micros: spentMicros,
      budget_usd_micros: budgetMicros
    });
    return { allowed: false, spentMicros, budgetMicros };
  }
  return { allowed: true, spentMicros, budgetMicros };
}

/** Registra cada intento de envío OTP en `otp_send_log`. */
export async function logOtpSend(entry: {
  phone: string;
  ip?: string | null;
  purpose: string;
  provider: string;
  delivered: boolean;
  simulated?: boolean;
  errorCode?: string | number | null;
  costUsdMicros?: number;
}): Promise<void> {
  const cost =
    typeof entry.costUsdMicros === 'number'
      ? Math.max(0, Math.round(entry.costUsdMicros))
      : entry.delivered && !entry.simulated && entry.provider === 'TWILIO_SMS'
        ? DEFAULT_UNIT_COST_MICROS.SMS
        : entry.delivered && !entry.simulated && entry.provider === 'META_WHATSAPP'
          ? DEFAULT_UNIT_COST_MICROS.WHATSAPP
          : 0;

  await coreDb
    .prepare(
      `INSERT INTO public.otp_send_log (id, phone, ip, purpose, provider, delivered, simulated, error_code, cost_usd_micros, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      randomId('otplog', 8),
      entry.phone,
      entry.ip ?? null,
      entry.purpose || 'GENERAL',
      entry.provider,
      Boolean(entry.delivered),
      Boolean(entry.simulated),
      entry.errorCode !== undefined && entry.errorCode !== null ? String(entry.errorCode) : null,
      cost,
      nowIso()
    );
}
