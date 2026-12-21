// Kuota v5.1 · Resiliencia operativa, automatización y colas durables en PostgreSQL:
//   1) Leader Lock distribuido (pg_try_advisory_xact_lock) para workers multi-réplica sin duplicados
//   2) Cola Outbox durable (async_outbox_jobs) con reintentos exponenciales y Dead Letter Queue
//   3) Liberador automático de stock reservado y checkouts expirados (reapExpiredAgenticCheckoutsAndOrders)
import { db } from '../db/database.js';
import { sendWhatsAppText } from '../integrations/messaging.js';
import { randomId } from '../security/crypto.js';
import { addMinutes, nowIso } from '../security/time.js';
import { emitMerchantSync } from './paymentEventsBus.js';

export type OutboxHandler = (payload: Record<string, any>, job: Record<string, any>) => Promise<void>;

const handlers = new Map<string, OutboxHandler>();

export function registerOutboxHandler(jobType: string, handler: OutboxHandler) {
  handlers.set(jobType, handler);
}

// Handlers integrados de producción
registerOutboxHandler('WHATSAPP_MERCHANT_ORDER_ALERT', async (payload) => {
  const phone = String(payload.phone || '').trim();
  const message = String(payload.message || '').trim();
  const orderId = String(payload.order_id || '').trim();
  if (!phone || !message) return;
  await sendWhatsAppText(phone, message);
  if (orderId) {
    await db.prepare('UPDATE store_orders SET wa_approval_notified_at = COALESCE(wa_approval_notified_at, ?) WHERE id = ?').run(nowIso(), orderId);
  }
});

registerOutboxHandler('WHATSAPP_BUYER_STATUS_ALERT', async (payload) => {
  const phone = String(payload.phone || '').trim();
  const message = String(payload.message || '').trim();
  if (!phone || !message) return;
  await sendWhatsAppText(phone, message);
});

/**
 * Ejecuta `fn` solo si esta réplica adquiere el candado transaccional PostgreSQL `jobKey`.
 * Evita cron duplicados cuando Kuota escala horizontalmente a 2+ contenedores.
 */
export async function withLeaderLock<T>(jobKey: string, fn: () => Promise<T>): Promise<{ acquired: boolean; result?: T }> {
  return db.tx(async () => {
    const row = (await db.get('SELECT pg_try_advisory_xact_lock(hashtext(?)) AS acquired', jobKey)) as { acquired?: boolean } | undefined;
    if (!row?.acquired) return { acquired: false };
    const result = await fn();
    return { acquired: true, result };
  });
}

/** Encola un trabajo durable en PostgreSQL (idempotente si `dedupeKey` ya existe). */
export async function enqueueOutboxJob(params: {
  jobType: string;
  dedupeKey?: string | null;
  merchantId?: string | null;
  payload: Record<string, unknown>;
  maxAttempts?: number;
  runImmediately?: boolean;
}): Promise<{ id: string; enqueued: boolean }> {
  const id = randomId('job', 10);
  const ts = nowIso();
  const maxAttempts = Math.max(1, Math.min(10, Number(params.maxAttempts || 5)));

  const ins = await db
    .prepare(
      `INSERT INTO async_outbox_jobs (id, job_type, dedupe_key, merchant_id, payload_json, status, attempts, max_attempts, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?)
       ON CONFLICT (dedupe_key) DO NOTHING`
    )
    .run(
      id,
      params.jobType,
      params.dedupeKey ?? null,
      params.merchantId ?? null,
      JSON.stringify(params.payload ?? {}),
      maxAttempts,
      ts,
      ts,
      ts
    );

  if (ins.changes === 0) {
    return { id, enqueued: false };
  }

  if (params.runImmediately) {
    void processSingleOutboxJobById(id).catch(() => {});
  }
  return { id, enqueued: true };
}

function nextBackoffIso(attemptNumber: number): string {
  // 5s -> 20s -> 80s -> 320s -> 600s (tope 10 min)
  const delaySec = Math.min(600, 5 * Math.pow(4, Math.max(0, attemptNumber - 1)));
  return new Date(Date.now() + delaySec * 1000).toISOString();
}

async function executeClaimedJob(job: Record<string, any>): Promise<'COMPLETED' | 'RETRY' | 'DEAD'> {
  const handler = handlers.get(String(job.job_type));
  const ts = nowIso();
  const attemptNum = Number(job.attempts || 0);
  const maxAttempts = Number(job.max_attempts || 5);

  if (!handler) {
    await db
      .prepare("UPDATE async_outbox_jobs SET status = 'DEAD', last_error = ?, updated_at = ? WHERE id = ?")
      .run(`No existe handler para ${job.job_type}`, ts, job.id);
    return 'DEAD';
  }

  try {
    const payload = JSON.parse(String(job.payload_json || '{}')) as Record<string, any>;
    await handler(payload, job);
    await db
      .prepare("UPDATE async_outbox_jobs SET status = 'COMPLETED', last_error = NULL, completed_at = ?, updated_at = ? WHERE id = ?")
      .run(ts, ts, job.id);
    return 'COMPLETED';
  } catch (err) {
    const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 400);
    if (attemptNum >= maxAttempts) {
      await db
        .prepare("UPDATE async_outbox_jobs SET status = 'DEAD', last_error = ?, updated_at = ? WHERE id = ?")
        .run(errMsg, ts, job.id);
      return 'DEAD';
    }
    const nextAt = nextBackoffIso(attemptNum);
    await db
      .prepare("UPDATE async_outbox_jobs SET status = 'PENDING', next_run_at = ?, last_error = ?, locked_at = NULL, updated_at = ? WHERE id = ?")
      .run(nextAt, errMsg, ts, job.id);
    return 'RETRY';
  }
}

export async function processSingleOutboxJobById(jobId: string): Promise<'COMPLETED' | 'RETRY' | 'DEAD' | 'SKIPPED'> {
  const ts = nowIso();
  const claimed = (await db
    .prepare(
      `UPDATE async_outbox_jobs
       SET status = 'PROCESSING', attempts = attempts + 1, locked_at = ?, updated_at = ?
       WHERE id = ? AND status = 'PENDING'
       RETURNING *`
    )
    .get(ts, ts, jobId)) as Record<string, any> | undefined;
  if (!claimed) return 'SKIPPED';
  return executeClaimedJob(claimed);
}

/**
 * Procesa un lote de trabajos vencidos en `async_outbox_jobs` (seguro para múltiples réplicas).
 * v5.22: concurrencia acotada (default 8) + límite configurable hasta 500 + presupuesto de tiempo
 * para drenar miles de eventos/hora en Vercel Fluid Compute sin exceder maxDuration.
 */
export async function processPendingOutboxJobs(
  limit?: number,
  opts?: { concurrency?: number; maxDurationMs?: number }
): Promise<{ processed: number; completed: number; retried: number; dead: number; remaining: number; timed_out: boolean }> {
  const ts = nowIso();
  const staleLockCutoff = addMinutes(new Date(ts), -5).toISOString();
  const defaultLimit = Number(process.env.KUOTA_OUTBOX_BATCH_SIZE) || 150;
  const effectiveLimit = Math.max(1, Math.min(500, Number.isFinite(limit) ? Number(limit) : defaultLimit));
  const concurrency = Math.max(1, Math.min(20, opts?.concurrency ?? (Number(process.env.KUOTA_OUTBOX_CONCURRENCY) || 8)));
  const maxDurationMs = Math.max(1000, opts?.maxDurationMs ?? 15_000);
  const deadline = Date.now() + maxDurationMs;

  // Recuperar trabajos bloqueados si un contenedor murió a mitad de ejecución (>5 min en PROCESSING)
  await db
    .prepare("UPDATE async_outbox_jobs SET status = 'PENDING', locked_at = NULL, updated_at = ? WHERE status = 'PROCESSING' AND locked_at < ?")
    .run(ts, staleLockCutoff);

  const due = (await db
    .prepare(
      `SELECT id FROM async_outbox_jobs
       WHERE status = 'PENDING' AND next_run_at <= ?
       ORDER BY next_run_at ASC
       LIMIT ?`
    )
    .all(ts, effectiveLimit)) as Array<{ id: string }>;

  let completed = 0;
  let retried = 0;
  let dead = 0;
  let timedOut = false;
  let cursor = 0;

  const workerCount = Math.min(concurrency, Math.max(1, due.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < due.length) {
        if (Date.now() >= deadline) {
          timedOut = true;
          return;
        }
        const idx = cursor++;
        if (idx >= due.length) return;
        const res = await processSingleOutboxJobById(due[idx].id);
        if (res === 'COMPLETED') completed++;
        else if (res === 'RETRY') retried++;
        else if (res === 'DEAD') dead++;
      }
    })
  );

  const remRow = (await db
    .prepare("SELECT count(*) AS n FROM async_outbox_jobs WHERE status = 'PENDING' AND next_run_at <= ?")
    .get(nowIso())) as { n?: number } | undefined;
  const remaining = Number(remRow?.n || 0);

  return { processed: completed + retried + dead, completed, retried, dead, remaining, timed_out: timedOut };
}

export async function getOutboxMetrics(): Promise<{ pending: number; processing: number; dead: number; completed_total: number }> {
  try {
    const row = (await db
      .prepare(
        `SELECT
          count(*) FILTER (WHERE status = 'PENDING') AS pending,
          count(*) FILTER (WHERE status = 'PROCESSING') AS processing,
          count(*) FILTER (WHERE status = 'DEAD') AS dead,
          count(*) FILTER (WHERE status = 'COMPLETED') AS completed_total
         FROM async_outbox_jobs`
      )
      .get()) as Record<string, any> | undefined;
    return {
      pending: Number(row?.pending || 0),
      processing: Number(row?.processing || 0),
      dead: Number(row?.dead || 0),
      completed_total: Number(row?.completed_total || 0)
    };
  } catch {
    return { pending: 0, processing: 0, dead: 0, completed_total: 0 };
  }
}

/**
 * Automatización crítica de inventario:
 *  - Expira sesiones de checkout MCP/UCP abandonadas (`agent_checkout_sessions`)
 *  - Cancela pedidos impagos vencidos (`store_orders`) y devuelve su `reserved_stock` atómicamente
 *  - Purga caché vencida de `mcp_tool_idempotency`
 */
export async function reapExpiredAgenticCheckoutsAndOrders(): Promise<{
  expired_checkouts: number;
  expired_orders: number;
  released_units: number;
  pruned_idempotency: number;
}> {
  const ts = nowIso();

  const chkUpd = await db
    .prepare("UPDATE agent_checkout_sessions SET status = 'EXPIRED', updated_at = ? WHERE status IN ('OPEN', 'QUOTED') AND expires_at < ?")
    .run(ts, ts);

  const expiredOrders = (await db
    .prepare(
      `SELECT id, merchant_id, items_json
       FROM store_orders
       WHERE status IN ('PENDING', 'PENDING_PAYMENT') AND expires_at IS NOT NULL AND expires_at < ?
       LIMIT 200`
    )
    .all(ts)) as Array<{ id: string; merchant_id: string; items_json: string }>;

  let ordersCancelled = 0;
  let releasedUnits = 0;
  const reapDeadline = Date.now() + 10_000;

  for (const ord of expiredOrders) {
    if (Date.now() >= reapDeadline) break;
    const units = await db.tx(async () => {
      const upd = await db
        .prepare("UPDATE store_orders SET status = 'CANCELLED' WHERE id = ? AND status IN ('PENDING', 'PENDING_PAYMENT')")
        .run(ord.id);
      if (upd.changes !== 1) return -1;

      let freed = 0;
      let items: Array<{ product_id?: string; qty?: number }> = [];
      try {
        items = JSON.parse(String(ord.items_json || '[]'));
      } catch {
        items = [];
      }
      for (const it of items) {
        const qty = Number(it.qty || 0);
        if (it.product_id && qty > 0) {
          await db
            .prepare('UPDATE store_products SET reserved_stock = GREATEST(0, reserved_stock - ?), updated_at = ? WHERE product_id = ?')
            .run(qty, ts, it.product_id);
          freed += qty;
        }
      }
      await db
        .prepare("UPDATE order_payments SET status = 'EXPIRED' WHERE order_id = ? AND status = 'AWAITING_PAYMENT'")
        .run(ord.id);
      await db
        .prepare("UPDATE agent_checkout_sessions SET status = 'EXPIRED', updated_at = ? WHERE order_id = ? AND status = 'AWAITING_PAYMENT'")
        .run(ts, ord.id);
      return freed;
    });

    if (units >= 0) {
      ordersCancelled++;
      releasedUnits += units;
      emitMerchantSync(String(ord.merchant_id), 'orders', 'order.expired', ord.id, 'system');
      if (units > 0) emitMerchantSync(String(ord.merchant_id), 'catalog', 'stock.released', ord.id, 'system');
    }
  }

  const idemPruned = await db.prepare('DELETE FROM mcp_tool_idempotency WHERE expires_at < ?').run(ts);

  return {
    expired_checkouts: chkUpd.changes,
    expired_orders: ordersCancelled,
    released_units: releasedUnits,
    pruned_idempotency: idemPruned.changes
  };
}
