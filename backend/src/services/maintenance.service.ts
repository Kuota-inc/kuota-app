// Ciclo centralizado de mantenimiento (usado tanto por server.ts como por Vercel Schedules api/maintenance.mjs
// y POST /api/v1/internal/maintenance/run). Cada tarea usa candado distribuido withLeaderLock para idempotencia
// y presupuestos de tiempo acotados para escalar a 5,000+ comercios sin superar maxDuration=60s.
import { verifyAuditChain, verifyAuditChainTail } from '../security/audit.js';
import { pruneSecurityTables } from '../security/guards.js';
import { complaintsDigest } from './complaints.js';
import { runDueDailyCloses } from './dailyClose.service.js';
import { pruneOldFaceUsageLog } from './faceMatch.service.js';
import {
  processPendingOutboxJobs,
  reapExpiredAgenticCheckoutsAndOrders,
  withLeaderLock
} from './resilience.service.js';

export interface MaintenanceSummary {
  ok: boolean;
  execution_id: string | null;
  started_at: string;
  duration_ms: number;
  has_more_work: boolean;
  jobs: Record<string, { ok: boolean; result?: unknown; error?: string }>;
}

async function runLockedJob(
  lockKey: string,
  fn: () => Promise<unknown>
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const res = await withLeaderLock(lockKey, fn);
    return { ok: true, result: res };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runMaintenanceCycle(opts?: { executionId?: string }): Promise<MaintenanceSummary> {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const jobs: MaintenanceSummary['jobs'] = {};

  jobs.outbox = await runLockedJob('cron:outbox_worker', () => processPendingOutboxJobs());
  jobs.agentic_reaper = await runLockedJob('cron:agentic_reaper', () => reapExpiredAgenticCheckoutsAndOrders());
  jobs.daily_close = await runLockedJob('cron:daily_close', () => runDueDailyCloses());
  jobs.security_prune = await runLockedJob('cron:security_prune', () => pruneSecurityTables());
  jobs.face_usage_prune = await runLockedJob('cron:face_usage_prune', () => pruneOldFaceUsageLog(30));
  jobs.complaints = await runLockedJob('cron:complaints', () => complaintsDigest());
  jobs.audit_chain = await runLockedJob('cron:audit_chain', async () => {
    const r = process.env.KUOTA_AUDIT_FULL_CRON === '1'
      ? await verifyAuditChain()
      : await verifyAuditChainTail(1000);
    if (!r.ok) console.error('[ALERTA-SEGURIDAD] La cadena de la bitácora está rota', JSON.stringify(r));
    return r;
  });

  const outboxRes = (jobs.outbox.result as { result?: { remaining?: number } } | undefined)?.result;
  const closeRes = (jobs.daily_close.result as { result?: { remaining?: number } } | undefined)?.result;
  const hasMoreWork = Number(outboxRes?.remaining || 0) > 0 || Number(closeRes?.remaining || 0) > 0;

  const ok = Object.values(jobs).every((j) => j.ok);
  return {
    ok,
    execution_id: opts?.executionId ?? null,
    started_at: startedAt,
    duration_ms: Date.now() - t0,
    has_more_work: hasMoreWork,
    jobs
  };
}
