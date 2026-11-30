// Salud operativa para el equipo de operaciones: webhooks que fallan, conciliación que no corre
// o con excepciones, y revisiones de riesgo atascadas. Solo lee; no cambia nada.
// Los desembolsos a proveedores aún no existen (dependen de 360 Pay): no se simulan aquí.
import { paymentsDb as db } from '../db/client.js';
import { CAPTURED_NOT_CREDITED } from '../security/reconciliation.js';
import { addHours } from '../security/time.js';

export type Severity = 'WARN' | 'CRITICAL';
export interface OpsAlert {
  code: string;
  severity: Severity;
  message: string;
  count?: number;
}

export const OPS_THRESHOLDS = {
  /** La conciliación diaria debe haber corrido en las últimas 30 h (cron diario con margen). */
  reconciliationMaxAgeHours: 30,
  /** Rechazos de webhook en 24 h a partir de los cuales se avisa. */
  rejectedWebhooksWarn: 5,
  /** Firmas inválidas en 24 h: señal de ataque o de secreto mal configurado. */
  badSignatureWarn: 3,
  /** Revisiones de riesgo sin resolver tras estas horas retienen el cobro del comercio. */
  reviewMaxAgeHours: 24
} as const;

export interface HealthInput {
  lastReconciliation: { run_at: string; status: 'OK' | 'EXCEPTIONS'; exceptions: number } | null;
  rejectedByReason: Record<string, number>;
  capturedNotCredited: number;
  badSignatures: number;
  staleReviews: number;
  now: Date;
}

/** Reglas puras: de los conteos salen las alertas. Un cobro capturado y no abonado siempre es crítico. */
export function evaluateHealth(input: HealthInput): OpsAlert[] {
  const alerts: OpsAlert[] = [];
  const t = OPS_THRESHOLDS;

  const last = input.lastReconciliation;
  if (!last) {
    alerts.push({ code: 'RECONCILIATION_NEVER_RAN', severity: 'CRITICAL', message: 'La conciliación diaria nunca se ha ejecutado.' });
  } else {
    const ageH = (input.now.getTime() - new Date(last.run_at).getTime()) / 3_600_000;
    if (ageH > t.reconciliationMaxAgeHours) {
      alerts.push({
        code: 'RECONCILIATION_STALE',
        severity: 'CRITICAL',
        message: `La última conciliación fue hace ${Math.floor(ageH)} h; debería correr cada día.`
      });
    }
    if (last.status === 'EXCEPTIONS') {
      alerts.push({
        code: 'RECONCILIATION_EXCEPTIONS',
        severity: 'WARN',
        message: `La última conciliación dejó ${last.exceptions} excepción(es) por revisar.`,
        count: last.exceptions
      });
    }
  }

  if (input.capturedNotCredited > 0) {
    alerts.push({
      code: 'CAPTURED_NOT_CREDITED',
      severity: 'CRITICAL',
      message: `${input.capturedNotCredited} cobro(s) capturado(s) por 360pay que Kuota no abonó: requieren devolución o revisión manual.`,
      count: input.capturedNotCredited
    });
  }

  const rejected = Object.values(input.rejectedByReason).reduce((a, b) => a + b, 0);
  if (rejected >= t.rejectedWebhooksWarn) {
    alerts.push({ code: 'WEBHOOKS_REJECTED', severity: 'WARN', message: `${rejected} webhooks rechazados en 24 h.`, count: rejected });
  }
  if (input.badSignatures >= t.badSignatureWarn) {
    alerts.push({
      code: 'WEBHOOK_BAD_SIGNATURE',
      severity: 'WARN',
      message: `${input.badSignatures} webhooks con firma inválida en 24 h: revisa el secreto compartido o un posible ataque.`,
      count: input.badSignatures
    });
  }
  if (input.staleReviews > 0) {
    alerts.push({
      code: 'RISK_REVIEWS_STALE',
      severity: 'WARN',
      message: `${input.staleReviews} revisión(es) de riesgo llevan más de ${t.reviewMaxAgeHours} h sin resolver; el comercio sigue esperando su cobro.`,
      count: input.staleReviews
    });
  }
  return alerts;
}

export const overallStatus = (alerts: OpsAlert[]): 'OK' | 'WARN' | 'CRITICAL' =>
  alerts.some((a) => a.severity === 'CRITICAL') ? 'CRITICAL' : alerts.length ? 'WARN' : 'OK';

export async function opsHealth(now = new Date()) {
  const since = addHours(now, -24).toISOString();
  const reviewCutoff = addHours(now, -OPS_THRESHOLDS.reviewMaxAgeHours).toISOString();

  const lastRun = (await db
    .prepare('SELECT run_at, status, exceptions_json FROM reconciliation_runs ORDER BY run_at DESC LIMIT 1')
    .get()) as { run_at: string; status: 'OK' | 'EXCEPTIONS'; exceptions_json: string } | undefined;

  const byStatus = (await db
    .prepare('SELECT status, COUNT(*) AS n FROM webhook_events WHERE received_at >= ? GROUP BY status')
    .all(since)) as { status: string; n: number }[];
  const rejectedRows = (await db
    .prepare("SELECT COALESCE(reason, 'SIN_MOTIVO') AS reason, COUNT(*) AS n FROM webhook_events WHERE status = 'REJECTED' AND received_at >= ? GROUP BY 1")
    .all(since)) as { reason: string; n: number }[];
  const rejectedByReason = Object.fromEntries(rejectedRows.map((r) => [r.reason, Number(r.n)]));

  const captured = (await db
    .prepare("SELECT reason FROM webhook_events WHERE type = 'payment_captured' AND status = 'REJECTED' AND received_at >= ?")
    .all(since)) as { reason: string }[];
  const capturedNotCredited = captured.filter((r) => CAPTURED_NOT_CREDITED.has(r.reason)).length;

  const badSignatures = Number(
    ((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'WEBHOOK_REJECTED' AND ts >= ?").get(since)) as { n: number }).n
  );
  const staleReviews = Number(
    ((await db.prepare('SELECT COUNT(*) AS n FROM risk_reviews WHERE resolved_at IS NULL AND opened_at < ?').get(reviewCutoff)) as { n: number }).n
  );

  let exceptions = 0;
  if (lastRun) {
    try {
      exceptions = (JSON.parse(lastRun.exceptions_json) as unknown[]).length;
    } catch {
      exceptions = 0;
    }
  }
  const alerts = evaluateHealth({
    lastReconciliation: lastRun ? { run_at: lastRun.run_at, status: lastRun.status, exceptions } : null,
    rejectedByReason,
    capturedNotCredited,
    badSignatures,
    staleReviews,
    now
  });

  return {
    status: overallStatus(alerts),
    checked_at: now.toISOString(),
    alerts,
    webhooks_24h: {
      by_status: Object.fromEntries(byStatus.map((r) => [r.status, Number(r.n)])),
      rejected_by_reason: rejectedByReason,
      bad_signatures: badSignatures
    },
    reconciliation: lastRun ? { last_run_at: lastRun.run_at, status: lastRun.status, exceptions } : null,
    stale_risk_reviews: staleReviews,
    // Honestidad operativa: lo que todavía no se puede vigilar.
    not_monitored: ['PAYOUTS (los desembolsos a proveedores aún no existen: dependen de la integración con 360 Pay)']
  };
}
