// Frente 2 · Control de abusos y presupuesto diario de OTP (WhatsApp + SMS) en `otp_send_log`.
// Topes obligatorios:
//   - 60 segundos entre envíos al mismo teléfono
//   - 5 envíos por hora al mismo teléfono
//   - 10 envíos por día al mismo teléfono
//   - Tope global diario configurable: KUOTA_OTP_GLOBAL_DAILY_CAP (por defecto 2,000)
//   - Presupuesto diario de SMS configurable: KUOTA_SMS_DAILY_BUDGET_USD (por defecto USD 5.00),
//     contabilizado en `otp_send_log.cost_usd_micros`; al llegar se bloquea y alerta a operaciones.
import { db } from '../db/client.js';
import { randomId } from '../security/crypto.js';
import { nowIso } from '../security/time.js';
import { sendOpsAlert } from './opsAlert.service.js';
import { getUnitCostMicros } from './usageGuard.service.js';

const COOLDOWN_SECONDS = 60;
const HOURLY_CAP_PER_PHONE = 5;
const DAILY_CAP_PER_PHONE = 10;

export function otpGlobalDailyCap(): number {
  const raw = process.env.KUOTA_OTP_GLOBAL_DAILY_CAP;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return 2000;
}

export function smsDailyBudgetMicros(): number {
  const raw = process.env.KUOTA_SMS_DAILY_BUDGET_USD;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1_000_000);
  }
  return 5_000_000; // USD 5.00 por defecto
}

export function smsUnitCostMicros(): number {
  const raw = process.env.KUOTA_SMS_UNIT_COST_USD;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1_000_000);
  }
  return getUnitCostMicros('SMS');
}

export interface OtpCapCheckFailure {
  allowed: false;
  status: 429;
  code: 'OTP_COOLDOWN' | 'OTP_HOURLY_CAP' | 'OTP_DAILY_CAP' | 'OTP_GLOBAL_DAILY_CAP';
  message: string;
  retryAfterSec?: number;
}

export type OtpCapCheckResult = { allowed: true } | OtpCapCheckFailure;

function startOfTodayUtcIso(now = new Date()): string {
  return `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
}

/** Verifica los 4 topes OTP contra `otp_send_log` ANTES de invocar al proveedor. */
export async function checkOtpSendCaps(phone: string): Promise<OtpCapCheckResult> {
  if (!db.isOpen) return { allowed: true };

  const now = new Date();
  const sinceCooldown = new Date(now.getTime() - COOLDOWN_SECONDS * 1000).toISOString();
  const sinceHour = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  const sinceDay = startOfTodayUtcIso(now);

  // 1. Tope por hora (5/hora por teléfono) y diario (10/día por teléfono)
  const [hourRow, dayRow, globalRow, lastRow] = (await Promise.all([
    db
      .prepare('SELECT COUNT(*)::int AS cnt FROM public.otp_send_log WHERE phone = ? AND created_at >= ?')
      .get(phone, sinceHour),
    db
      .prepare('SELECT COUNT(*)::int AS cnt FROM public.otp_send_log WHERE phone = ? AND created_at >= ?')
      .get(phone, sinceDay),
    db
      .prepare('SELECT COUNT(*)::int AS cnt FROM public.otp_send_log WHERE created_at >= ?')
      .get(sinceDay),
    db
      .prepare('SELECT created_at FROM public.otp_send_log WHERE phone = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1')
      .get(phone, sinceCooldown)
  ])) as [
    { cnt?: number } | undefined,
    { cnt?: number } | undefined,
    { cnt?: number } | undefined,
    { created_at?: string } | undefined
  ];

  const hourCount = Number(hourRow?.cnt ?? 0);
  if (hourCount >= HOURLY_CAP_PER_PHONE) {
    return {
      allowed: false,
      status: 429,
      code: 'OTP_HOURLY_CAP',
      message: 'Superaste el máximo de 5 códigos por hora para este celular. Intenta más tarde.',
      retryAfterSec: 3600
    };
  }

  const dayCount = Number(dayRow?.cnt ?? 0);
  if (dayCount >= DAILY_CAP_PER_PHONE) {
    return {
      allowed: false,
      status: 429,
      code: 'OTP_DAILY_CAP',
      message: 'Superaste el máximo de 10 códigos diarios para este celular. Intenta mañana.',
      retryAfterSec: 3600
    };
  }

  const globalCap = otpGlobalDailyCap();
  const globalCount = Number(globalRow?.cnt ?? 0);
  if (globalCount >= globalCap) {
    return {
      allowed: false,
      status: 429,
      code: 'OTP_GLOBAL_DAILY_CAP',
      message: 'El servicio de verificación alcanzó su capacidad diaria. Intenta más tarde.',
      retryAfterSec: 300
    };
  }

  if (lastRow?.created_at) {
    const elapsedSec = Math.floor((now.getTime() - new Date(lastRow.created_at).getTime()) / 1000);
    const remaining = Math.max(1, COOLDOWN_SECONDS - elapsedSec);
    return {
      allowed: false,
      status: 429,
      code: 'OTP_COOLDOWN',
      message: `Espera ${remaining} segundos antes de solicitar otro código para este celular.`,
      retryAfterSec: remaining
    };
  }

  return { allowed: true };
}

/** Comprueba el presupuesto diario de SMS en `otp_send_log`; alerta y bloquea al superarlo. */
export async function checkSmsDailyBudget(phone: string, purpose: string, ip?: string | null): Promise<{ allowed: boolean; spentMicros: number; budgetMicros: number }> {
  const budgetMicros = smsDailyBudgetMicros();
  const unitMicros = smsUnitCostMicros();

  if (!db.isOpen) return { allowed: unitMicros <= budgetMicros, spentMicros: 0, budgetMicros };

  const sinceDay = startOfTodayUtcIso();
  const row = (await db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd_micros), 0)::bigint AS spent
       FROM public.otp_send_log
       WHERE provider = 'TWILIO_SMS' AND created_at >= ?`
    )
    .get(sinceDay)) as { spent?: number } | undefined;

  const spentMicros = Number(row?.spent ?? 0);
  if (spentMicros + unitMicros > budgetMicros) {
    await logOtpSend({
      phone,
      ip: ip ?? null,
      purpose,
      provider: 'TWILIO_SMS',
      delivered: false,
      errorCode: 'SMS_BUDGET_EXCEEDED',
      costUsdMicros: 0
    });
    void sendOpsAlert({
      event: 'SMS_DAILY_BUDGET_REACHED',
      severity: 'critical',
      service: 'SMS',
      message: `Presupuesto diario de SMS alcanzado ($${(spentMicros / 1_000_000).toFixed(2)} / $${(budgetMicros / 1_000_000).toFixed(2)}). Envíos SMS detenidos.`,
      details: {
        spent_usd: Number((spentMicros / 1_000_000).toFixed(4)),
        budget_usd: Number((budgetMicros / 1_000_000).toFixed(4)),
        purpose
      }
    });
    return { allowed: false, spentMicros, budgetMicros };
  }

  return { allowed: true, spentMicros, budgetMicros };
}

export async function logOtpSend(entry: {
  phone: string;
  ip?: string | null;
  purpose: string;
  provider: string;
  delivered: boolean;
  errorCode?: string | number | null;
  costUsdMicros?: number;
}): Promise<void> {
  if (!db.isOpen) return;
  await db
    .prepare(
      `INSERT INTO public.otp_send_log (id, phone, ip, purpose, provider, delivered, error_code, cost_usd_micros, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      randomId('osl', 8),
      entry.phone,
      entry.ip ?? null,
      entry.purpose,
      entry.provider,
      Boolean(entry.delivered),
      entry.errorCode !== undefined && entry.errorCode !== null ? String(entry.errorCode) : null,
      Math.max(0, Math.round(entry.costUsdMicros ?? 0)),
      nowIso()
    );
}
