// Bus pub/sub resiliente para eventos de pago y sincronización Store Studio ↔ App (< 100 ms).
// v5.1: Puente horizontal multi-réplica vía PostgreSQL LISTEN/NOTIFY (sin requerir Redis),
// con reconexión exponencial automática y respaldo local en memoria para desarrollo/pruebas.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { normalizePgConnection, resolveMigrationPostgresUrl } from '../db/client.js';
import { redisPublishRealtimeEvent, upstashRedisEnabled } from '../integrations/upstashRedis.js';
import type { CashierFeedItem } from './cashierLink.service.js';

export type MerchantSyncTopic = 'store' | 'catalog' | 'collections' | 'orders' | 'delivery' | 'sales' | 'refunds';
export type MerchantSyncSource = 'studio' | 'app' | 'storefront' | 'agent' | 'system';

export interface MerchantSyncEvent {
  version: number;
  topic: MerchantSyncTopic;
  action: string;
  entity_id: string | null;
  source: MerchantSyncSource;
  ts: string;
}

const INSTANCE_ID = crypto.randomUUID().slice(0, 12);
const PG_CHANNEL = 'kuota_realtime_events';

const bus = new EventEmitter();
bus.setMaxListeners(0); // Sin límite artificial para picos de 10,000 conexiones SSE/eventos

let activeSseConnections = 0;

export function maxSsePerInstance(): number {
  const raw = Number(process.env.KUOTA_MAX_SSE_PER_INSTANCE);
  if (Number.isInteger(raw) && raw > 0) return raw;
  return process.env.VERCEL ? 250 : 5000;
}

/**
 * Reserva un slot SSE acotado por instancia para proteger contra tormentas de 10,000 streams en serverless.
 * Devuelve la función de liberación o `null` si la instancia alcanzó su tope seguro (el cliente degrada a polling ETag).
 */
export function acquireSseSlot(): (() => void) | null {
  if (activeSseConnections >= maxSsePerInstance()) return null;
  activeSseConnections += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeSseConnections = Math.max(0, activeSseConnections - 1);
  };
}

export function getSseStats(): { active: number; max_per_instance: number } {
  return { active: activeSseConnections, max_per_instance: maxSsePerInstance() };
}

/** Jitter aleatorio para retry y reciclaje serverless (evita reconexiones sincronizadas de 10,000 clientes). */
export function jitteredSseTiming(): { retryMs: number; recycleMs: number } {
  const retryMs = 3000 + Math.floor(Math.random() * 4500);
  const recycleMs = 42_000 + Math.floor(Math.random() * 10_000);
  return { retryMs, recycleMs };
}

const syncVersions = new Map<string, { version: number; lastEvent: MerchantSyncEvent | null }>();
const MAX_SYNC_STATES = 5000;

const paymentChannel = (merchantId: string) => `payment:${merchantId}`;
const revokeChannel = (merchantId: string) => `cashier-revoke:${merchantId}`;
const syncChannel = (merchantId: string) => `sync:${merchantId}`;

type BridgeEnvelope =
  | { origin: string; kind: 'sync'; merchantId: string; event: MerchantSyncEvent }
  | { origin: string; kind: 'payment'; merchantId: string; item: CashierFeedItem }
  | { origin: string; kind: 'revoke'; merchantId: string };

let pgListenerClient: any = null;
let pgBridgeActive = false;
let pgBridgeStopped = true;
let pgReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pgReconnectDelayMs = 2000;
const MAX_PG_NOTIFY_QUEUE = 200;
let pgNotifyQueue: string[] = [];
let pgNotifyDraining = false;

function recordLocalSync(merchantId: string, ev: MerchantSyncEvent) {
  if (!syncVersions.has(merchantId) && syncVersions.size >= MAX_SYNC_STATES) {
    const oldestKey = syncVersions.keys().next().value;
    if (oldestKey) syncVersions.delete(oldestKey);
  }
  const cur = syncVersions.get(merchantId)?.version ?? 0;
  const nextEv = ev.version > cur ? ev : { ...ev, version: cur + 1 };
  syncVersions.set(merchantId, { version: nextEv.version, lastEvent: nextEv });
  bus.emit(syncChannel(merchantId), nextEv);
  return nextEv;
}

function drainPgNotifyQueue() {
  if (pgNotifyDraining || !pgBridgeActive || !pgListenerClient) return;
  pgNotifyDraining = true;
  void (async () => {
    try {
      // Serializar pg_notify sobre pgListenerClient evita llamadas concurrentes a client.query()
      // (DeprecationWarning que será error en pg@9).
      while (pgNotifyQueue.length > 0 && pgBridgeActive && pgListenerClient) {
        const raw = pgNotifyQueue.shift()!;
        const client = pgListenerClient;
        await client.query('SELECT pg_notify($1, $2)', [PG_CHANNEL, raw]);
      }
    } catch {
      /* el evento local ya fue entregado; la reconexión del listener se encarga si cayó */
    } finally {
      pgNotifyDraining = false;
      if (pgNotifyQueue.length > 0 && pgBridgeActive && pgListenerClient) {
        drainPgNotifyQueue();
      }
    }
  })();
}

function publishToPgBridge(env: BridgeEnvelope) {
  const raw = JSON.stringify(env);
  if (upstashRedisEnabled()) {
    void redisPublishRealtimeEvent(env.merchantId, raw).catch(() => {});
  }
  if (!pgBridgeActive || !pgListenerClient) return;
  if (Buffer.byteLength(raw, 'utf8') > 7400) return; // límite NOTIFY PostgreSQL = 8000 bytes
  if (pgNotifyQueue.length >= MAX_PG_NOTIFY_QUEUE) pgNotifyQueue.shift();
  pgNotifyQueue.push(raw);
  drainPgNotifyQueue();
}

async function connectPgListener(databaseUrl: string) {
  if (pgBridgeStopped) return;
  try {
    const { default: pg } = await import('pg');
    const norm = normalizePgConnection(databaseUrl);
    const client = new pg.Client({
      connectionString: norm.connectionString,
      ...(norm.ssl ? { ssl: norm.ssl } : {})
    });
    client.on('error', (err: Error) => {
      console.error('[realtime-bus] pg listener error:', err.message);
      scheduleReconnect(databaseUrl);
    });
    client.on('end', () => {
      pgBridgeActive = false;
      if (!pgBridgeStopped) scheduleReconnect(databaseUrl);
    });
    client.on('notification', (msg: { channel?: string; payload?: string }) => {
      if (msg.channel !== PG_CHANNEL || !msg.payload) return;
      try {
        const env = JSON.parse(msg.payload) as BridgeEnvelope;
        if (!env || env.origin === INSTANCE_ID || !env.merchantId) return;
        if (env.kind === 'sync' && env.event) {
          recordLocalSync(env.merchantId, env.event);
        } else if (env.kind === 'payment' && env.item) {
          bus.emit(paymentChannel(env.merchantId), env.item);
        } else if (env.kind === 'revoke') {
          bus.emit(revokeChannel(env.merchantId));
        }
      } catch {
        /* payload malformado ignorado */
      }
    });
    await client.connect();
    await client.query(`LISTEN ${PG_CHANNEL}`);
    pgListenerClient = client;
    pgBridgeActive = true;
    pgReconnectDelayMs = 2000;
  } catch (err) {
    pgBridgeActive = false;
    console.error('[realtime-bus] connect failed:', err instanceof Error ? err.message : err);
    scheduleReconnect(databaseUrl);
  }
}

function scheduleReconnect(databaseUrl: string) {
  if (pgBridgeStopped || pgReconnectTimer) return;
  pgBridgeActive = false;
  pgNotifyQueue = [];
  const old = pgListenerClient;
  pgListenerClient = null;
  if (old) old.end().catch(() => {});
  const delay = pgReconnectDelayMs;
  pgReconnectDelayMs = Math.min(30_000, pgReconnectDelayMs * 2);
  pgReconnectTimer = setTimeout(() => {
    pgReconnectTimer = null;
    void connectPgListener(databaseUrl);
  }, delay);
  pgReconnectTimer.unref?.();
}

/**
 * Inicia el puente multi-réplica PG LISTEN/NOTIFY SOLO en servidores persistentes (Railway / VPS / Docker).
 * En Vercel Serverless (process.env.VERCEL), pg_listen se omite por defecto para no abrir conexiones
 * PostgreSQL directas persistentes por cada instancia efímera (a 5,000 comercios saturaría max_connections).
 */
export async function startRealtimeEventBridge(): Promise<void> {
  const isServerless = Boolean(process.env.VERCEL);
  if (process.env.NODE_ENV === 'test' || process.env.KUOTA_DISABLE_PG_LISTEN === '1') return;
  if (isServerless && process.env.KUOTA_ENABLE_PG_LISTEN_SERVERLESS !== '1') return;
  const url = resolveMigrationPostgresUrl(process.env);
  if (!url) return;
  pgBridgeStopped = false;
  await connectPgListener(url);
}

export async function stopRealtimeEventBridge(): Promise<void> {
  pgBridgeStopped = true;
  pgBridgeActive = false;
  pgNotifyQueue = [];
  if (pgReconnectTimer) {
    clearTimeout(pgReconnectTimer);
    pgReconnectTimer = null;
  }
  const client = pgListenerClient;
  pgListenerClient = null;
  if (client) {
    await client.end().catch(() => {});
  }
}

export function getRealtimeBusStatus(): {
  mode: 'pg_listen' | 'upstash_redis' | 'local_serverless' | 'local';
  instance_id: string;
  channel: string;
} {
  const mode = pgBridgeActive
    ? 'pg_listen'
    : upstashRedisEnabled()
      ? 'upstash_redis'
      : process.env.VERCEL
        ? 'local_serverless'
        : 'local';
  return {
    mode,
    instance_id: INSTANCE_ID,
    channel: PG_CHANNEL
  };
}

export function getMerchantSyncState(merchantId: string): { version: number; last_event: MerchantSyncEvent | null } {
  const st = syncVersions.get(merchantId);
  return { version: st?.version ?? 0, last_event: st?.lastEvent ?? null };
}

export function emitMerchantSync(
  merchantId: string,
  topic: MerchantSyncTopic,
  action: string,
  entityId: string | null = null,
  source: MerchantSyncSource = 'system'
): MerchantSyncEvent | null {
  if (!merchantId) return null;
  const prev = syncVersions.get(merchantId)?.version ?? 0;
  const ev: MerchantSyncEvent = {
    version: prev + 1,
    topic,
    action,
    entity_id: entityId,
    source,
    ts: new Date().toISOString()
  };
  const finalEv = recordLocalSync(merchantId, ev);
  publishToPgBridge({ origin: INSTANCE_ID, kind: 'sync', merchantId, event: finalEv });
  return finalEv;
}

export function subscribeMerchantSync(
  merchantId: string,
  handler: (ev: MerchantSyncEvent) => void
): () => void {
  const ch = syncChannel(merchantId);
  bus.on(ch, handler);
  return () => {
    bus.off(ch, handler);
  };
}

export function emitMerchantPayment(merchantId: string, item: CashierFeedItem) {
  if (!merchantId) return;
  bus.emit(paymentChannel(merchantId), item);
  publishToPgBridge({ origin: INSTANCE_ID, kind: 'payment', merchantId, item });
  emitMerchantSync(merchantId, 'sales', 'payment.received', item.id ?? null, 'system');
}

export function subscribeMerchantPayments(
  merchantId: string,
  handler: (item: CashierFeedItem) => void
): () => void {
  const ch = paymentChannel(merchantId);
  bus.on(ch, handler);
  return () => {
    bus.off(ch, handler);
  };
}

export function emitCashierRevoked(merchantId: string) {
  if (!merchantId) return;
  bus.emit(revokeChannel(merchantId));
  publishToPgBridge({ origin: INSTANCE_ID, kind: 'revoke', merchantId });
}

export function subscribeCashierRevoked(merchantId: string, handler: () => void): () => void {
  const ch = revokeChannel(merchantId);
  bus.on(ch, handler);
  return () => {
    bus.off(ch, handler);
  };
}

export function closeAllPaymentStreams() {
  bus.emit('shutdown');
}

export function onStreamShutdown(handler: () => void): () => void {
  bus.on('shutdown', handler);
  return () => {
    bus.off('shutdown', handler);
  };
}
