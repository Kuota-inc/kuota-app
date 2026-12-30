// Bitácora inmutable: cada fila guarda el hash SHA-256 de la anterior (cadena
// pública) y además un HMAC-SHA256 keyed con sessionSecret (cadena privada).
// La tabla rechaza UPDATE/DELETE por trigger. verifyAuditChain() verifica ambas.
// P1-6: anchorAuditChain() congela el HMAC tail en audit_anchors (también WORM).
import { paymentsDb as db } from '../db/client.js';
import { hmac, sha256Hex } from './crypto.js';
import { secrets } from './config.js';

export type ActorType = 'MERCHANT' | 'PAYER' | 'GATEWAY' | 'ADMIN' | 'SYSTEM';
export type AuditResult = 'OK' | 'DENIED' | 'FAILED';

export interface AuditEntry {
  actorType: ActorType;
  actorId?: string | null;
  action: string;
  target?: string | null;
  result: AuditResult;
  ip?: string | null;
  deviceId?: string | null;
  details?: Record<string, unknown>;
}

const GENESIS = '0'.repeat(64);
// Génesis para la cadena HMAC (distinto del SHA-256 para evitar colisión accidental).
const HMAC_GENESIS = 'h:' + '0'.repeat(62);
// Nunca deben llegar a la bitácora, aunque un llamador los pase por error.
const REDACT = new Set([
  'pin',
  'current_pin',
  'new_pin',
  'access_token',
  'step_up_token',
  'token',
  'secret',
  'document_image',
  'selfie_image',
  'dni_front',
  'dni_back',
  'selfie',
  'embedding',
  'template_enc'
]);

function redact(details: Record<string, unknown> | undefined): string | null {
  if (!details) return null;
  const clean = Object.fromEntries(Object.entries(details).map(([k, v]) => [k, REDACT.has(k) ? '[redacted]' : v]));
  return JSON.stringify(clean);
}

type Row = {
  seq: number;
  ts: string;
  actor_type: string;
  actor_id: string | null;
  action: string;
  target: string | null;
  result: string;
  ip: string | null;
  device_id: string | null;
  details_json: string | null;
  prev_hash: string;
  hash: string;
  hmac_hash: string | null;
  prev_hmac_hash: string | null;
};

function rowHash(r: Omit<Row, 'seq' | 'hash' | 'hmac_hash' | 'prev_hmac_hash'>): string {
  return sha256Hex(
    JSON.stringify([r.ts, r.actor_type, r.actor_id, r.action, r.target, r.result, r.ip, r.device_id, r.details_json, r.prev_hash])
  );
}

function rowHmac(r: Omit<Row, 'seq' | 'hash' | 'hmac_hash'>, prevHmacHash: string): string {
  return hmac(
    secrets.sessionSecret,
    JSON.stringify([r.ts, r.actor_type, r.actor_id, r.action, r.target, r.result, r.ip, r.device_id, r.details_json, r.prev_hash, prevHmacHash])
  );
}

const buildAuditRows = (
  entries: AuditEntry[],
  startPrev: string,
  startPrevHmac: string
) => {
  let prev = startPrev;
  let prevHmac = startPrevHmac;
  const built: Array<{
    ts: string;
    actor_type: ActorType;
    actor_id: string | null;
    action: string;
    target: string | null;
    result: AuditResult;
    ip: string | null;
    device_id: string | null;
    details_json: string | null;
    prev_hash: string;
    hash: string;
    hmac_hash: string;
    prev_hmac_hash: string;
  }> = [];
  for (const entry of entries) {
    const row = {
      ts: new Date().toISOString(),
      actor_type: entry.actorType,
      actor_id: entry.actorId ?? null,
      action: entry.action,
      target: entry.target ?? null,
      result: entry.result,
      ip: entry.ip ?? null,
      device_id: entry.deviceId ?? null,
      details_json: redact(entry.details),
      prev_hash: prev,
      prev_hmac_hash: prevHmac
    };
    const hash = rowHash(row);
    const hmacHash = rowHmac(row, prevHmac);
    built.push({ ...row, hash, hmac_hash: hmacHash });
    prev = hash;
    prevHmac = hmacHash;
  }
  return built;
};

async function appendBatchInTx(entries: AuditEntry[]) {
  if (entries.length === 0) return;
  await db.lock('kuota:audit-chain');
  const tail = (await db
    .prepare('SELECT hash, hmac_hash FROM audit_log ORDER BY seq DESC LIMIT 1')
    .get()) as { hash: string; hmac_hash: string | null } | undefined;
  const rows = buildAuditRows(entries, tail?.hash ?? GENESIS, tail?.hmac_hash ?? HMAC_GENESIS);

  // Inserción multi-fila en una sola sentencia SQL (1 solo lock + 1 SELECT + 1 INSERT para todo el lote).
  const placeholders: string[] = [];
  const params: unknown[] = [];
  for (const r of rows) {
    placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    params.push(
      r.ts,
      r.actor_type,
      r.actor_id,
      r.action,
      r.target,
      r.result,
      r.ip,
      r.device_id,
      r.details_json,
      r.prev_hash,
      r.hash,
      r.hmac_hash,
      r.prev_hmac_hash
    );
  }
  await db.run(
    `INSERT INTO audit_log
       (ts, actor_type, actor_id, action, target, result, ip, device_id, details_json, prev_hash, hash, hmac_hash, prev_hmac_hash)
     VALUES ${placeholders.join(', ')}`,
    ...params
  );
}

// v5.23 (escala 10,000 concurrentes): Group-Commit Coalescing.
// Agrupa múltiples llamadas concurrentes a audit() fuera de transacción en un único lock/INSERT atómico,
// multiplicando el throughput 10–30x sin perder ni un solo evento ni romper la cadena SHA-256/HMAC.
type PendingAudit = { entry: AuditEntry; resolve: () => void; reject: (err: unknown) => void };
const AUDIT_BATCH_MAX = 80;
let pendingAuditQueue: PendingAudit[] = [];
let auditFlushRunning = false;
let auditFlushScheduled = false;

async function drainAuditQueue() {
  if (auditFlushRunning) return;
  auditFlushRunning = true;
  try {
    while (pendingAuditQueue.length > 0) {
      const batch = pendingAuditQueue.splice(0, AUDIT_BATCH_MAX);
      try {
        await db.tx(() => appendBatchInTx(batch.map((b) => b.entry)));
        for (const item of batch) item.resolve();
      } catch (err) {
        for (const item of batch) item.reject(err);
      }
    }
  } finally {
    auditFlushRunning = false;
    if (pendingAuditQueue.length > 0) {
      void drainAuditQueue();
    }
  }
}

/** Agrega un evento; dentro de una transacción en curso se confirma/revierte junto; fuera, usa group-commit coalescing. */
export async function audit(entry: AuditEntry): Promise<void> {
  if (db.inTransaction()) {
    await appendBatchInTx([entry]);
    return;
  }
  return new Promise<void>((resolve, reject) => {
    pendingAuditQueue.push({ entry, resolve, reject });
    if (pendingAuditQueue.length >= AUDIT_BATCH_MAX) {
      auditFlushScheduled = false;
      void drainAuditQueue();
      return;
    }
    if (!auditFlushScheduled && !auditFlushRunning) {
      auditFlushScheduled = true;
      queueMicrotask(() => {
        auditFlushScheduled = false;
        void drainAuditQueue();
      });
    }
  });
}

export async function verifyAuditChain(): Promise<{ ok: boolean; count: number; broken_at_seq?: number; reason?: string }> {
  const rows = await db.prepare('SELECT * FROM audit_log ORDER BY seq ASC').all() as Row[];
  let prev = GENESIS;
  let prevHmac = HMAC_GENESIS;
  for (const r of rows) {
    // SHA-256 chain (all rows)
    if (r.prev_hash !== prev) return { ok: false, count: rows.length, broken_at_seq: r.seq, reason: 'eslabón SHA-256 faltante o reordenado' };
    if (rowHash(r) !== r.hash) return { ok: false, count: rows.length, broken_at_seq: r.seq, reason: 'contenido alterado (SHA-256)' };
    // HMAC chain (rows with hmac_hash set — post P1-6 deploy)
    if (r.hmac_hash !== null) {
      if (r.prev_hmac_hash !== prevHmac) return { ok: false, count: rows.length, broken_at_seq: r.seq, reason: 'eslabón HMAC faltante o reordenado' };
      if (rowHmac(r, prevHmac) !== r.hmac_hash) return { ok: false, count: rows.length, broken_at_seq: r.seq, reason: 'contenido alterado (HMAC)' };
      prevHmac = r.hmac_hash;
    }
    prev = r.hash;
  }
  return { ok: true, count: rows.length };
}

/**
 * Verificación incremental de la cola de la bitácora (últimos N eventos, por defecto 1,000).
 * Evita OOM y timeouts en el cron cada 15 min cuando audit_log supera decenas de miles de filas.
 */
export async function verifyAuditChainTail(limit = 1000): Promise<{ ok: boolean; count: number; total_rows: number; mode: 'full' | 'tail'; broken_at_seq?: number; reason?: string }> {
  const safeLimit = Math.max(10, Math.min(5000, Math.floor(limit)));
  const totalRow = (await db.prepare('SELECT count(*) AS n FROM audit_log').get()) as { n?: number } | undefined;
  const totalRows = Number(totalRow?.n || 0);
  if (totalRows <= safeLimit) {
    const full = await verifyAuditChain();
    return { ...full, total_rows: totalRows, mode: 'full' };
  }
  const rows = (await db
    .prepare('SELECT * FROM (SELECT * FROM audit_log ORDER BY seq DESC LIMIT ?) sub ORDER BY seq ASC')
    .all(safeLimit)) as Row[];
  if (rows.length === 0) return { ok: true, count: 0, total_rows: totalRows, mode: 'tail' };

  let prev = rows[0].prev_hash;
  let prevHmac = rows[0].prev_hmac_hash ?? HMAC_GENESIS;
  for (const r of rows) {
    if (r.prev_hash !== prev) return { ok: false, count: rows.length, total_rows: totalRows, mode: 'tail', broken_at_seq: r.seq, reason: 'eslabón SHA-256 faltante o reordenado' };
    if (rowHash(r) !== r.hash) return { ok: false, count: rows.length, total_rows: totalRows, mode: 'tail', broken_at_seq: r.seq, reason: 'contenido alterado (SHA-256)' };
    if (r.hmac_hash !== null) {
      if (r.prev_hmac_hash !== prevHmac) return { ok: false, count: rows.length, total_rows: totalRows, mode: 'tail', broken_at_seq: r.seq, reason: 'eslabón HMAC faltante o reordenado' };
      if (rowHmac(r, prevHmac) !== r.hmac_hash) return { ok: false, count: rows.length, total_rows: totalRows, mode: 'tail', broken_at_seq: r.seq, reason: 'contenido alterado (HMAC)' };
      prevHmac = r.hmac_hash;
    }
    prev = r.hash;
  }
  return { ok: true, count: rows.length, total_rows: totalRows, mode: 'tail' };
}

/** P1-6: congela el HMAC tail actual en audit_anchors (tabla WORM). */
export async function anchorAuditChain(note?: string): Promise<{ seq: number; hmac_hash: string }> {
  const tail = await db.prepare('SELECT seq, hmac_hash FROM audit_log WHERE hmac_hash IS NOT NULL ORDER BY seq DESC LIMIT 1').get() as { seq: number; hmac_hash: string } | undefined;
  if (!tail) throw Object.assign(new Error('No hay filas con HMAC para anclar.'), { status: 409, code: 'NOTHING_TO_ANCHOR' });
  await db.prepare(
    'INSERT INTO audit_anchors (anchored_at, seq, hmac_hash, note) VALUES (?, ?, ?, ?)'
  ).run(new Date().toISOString(), tail.seq, tail.hmac_hash, note ?? null);
  return { seq: tail.seq, hmac_hash: tail.hmac_hash };
}

export function recentAudit(limit = 50) {
  return db.prepare('SELECT * FROM audit_log ORDER BY seq DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 500));
}
