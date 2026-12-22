// Sincronización en tiempo real Store Studio (/studio) ↔ App móvil Kuota (SSE autenticado + invalidación SWR).
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { API_BASE, getAppVersionCode, getMerchantId, getMerchantToken, tryRefreshMerchantToken } from '../api/client';
import { deviceId } from '../api/payments';
import { invalidateSwr } from './swrCache';

export type MerchantSyncTopic = 'store' | 'catalog' | 'collections' | 'orders' | 'delivery' | 'sales' | 'refunds';

export interface MerchantSyncEvent {
  version: number;
  topic: MerchantSyncTopic;
  action: string;
  entity_id: string | null;
  source: 'studio' | 'app' | 'storefront' | 'agent' | 'system';
  ts: string;
}

type SyncListener = (ev: MerchantSyncEvent) => void;
type StatusListener = (status: 'live' | 'reconnecting' | 'idle') => void;

const listeners = new Set<SyncListener>();
const statusListeners = new Set<StatusListener>();

let controller: AbortController | null = null;
let reconnectTimer: number | null = null;
let pollTimer: number | null = null;
let pollEtag = '';
let backoffMs = 1500;
let lastVersion = 0;
let activeMerchantId: string | null = null;
let currentStatus: 'live' | 'reconnecting' | 'idle' = 'idle';
let lifecycleBound = false;
let authBlockedToken: string | null = null;

function setStatus(next: 'live' | 'reconnecting' | 'idle') {
  if (currentStatus === next) return;
  currentStatus = next;
  statusListeners.forEach((fn) => {
    try {
      fn(next);
    } catch {
      /* noop */
    }
  });
}

function invalidateCachesForTopic(topic: MerchantSyncTopic, merchantId: string) {
  if (topic === 'sales' || topic === 'orders' || topic === 'refunds') {
    invalidateSwr('home_v2', merchantId);
    invalidateSwr('sales_summary_', merchantId);
    invalidateSwr('sales_list_', merchantId);
  } else if (topic === 'store' || topic === 'catalog' || topic === 'collections') {
    invalidateSwr('home_v2', merchantId);
  }
}

function dispatchEvent(ev: MerchantSyncEvent, merchantId: string) {
  if (ev.version > lastVersion) lastVersion = ev.version;
  invalidateCachesForTopic(ev.topic, merchantId);
  listeners.forEach((fn) => {
    try {
      fn(ev);
    } catch {
      /* noop */
    }
  });
}

function stopStream() {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (controller) {
    controller.abort();
    controller = null;
  }
}

async function pollSyncState(intervalMs: number, remainingPolls: number) {
  if (listeners.size === 0 || (typeof document !== 'undefined' && document.hidden)) {
    setStatus('idle');
    return;
  }
  const merchantId = getMerchantId();
  const token = getMerchantToken();
  if (!merchantId || !token) {
    setStatus('idle');
    return;
  }
  try {
    const headers: Record<string, string> = {
      'X-Merchant-Id': merchantId,
      'X-Merchant-Token': token,
      'X-Device-Id': deviceId(),
      'X-Kuota-Client': 'app',
      'X-App-Version-Code': String(getAppVersionCode())
    };
    if (pollEtag) headers['If-None-Match'] = pollEtag;
    const res = await fetch(`${API_BASE}/merchants/me/sync/state`, { method: 'GET', headers });
    if (res.status === 401 || res.status === 403) {
      const outcome = await tryRefreshMerchantToken();
      if (outcome === 'INVALID') {
        authBlockedToken = token;
        setStatus('idle');
        return;
      }
    } else if (res.status === 304) {
      setStatus('live');
    } else if (res.ok) {
      const et = res.headers.get('ETag');
      if (et) pollEtag = et;
      const payload = await res.json().catch(() => null);
      setStatus('live');
      const serverVer = Number(payload?.version || 0);
      if (lastVersion > 0 && serverVer > lastVersion && payload?.last_event?.topic) {
        dispatchEvent(payload.last_event as MerchantSyncEvent, merchantId);
      } else if (serverVer > lastVersion) {
        lastVersion = serverVer;
      }
    }
  } catch {
    /* reintento silencioso */
  }
  if (listeners.size === 0 || (typeof document !== 'undefined' && document.hidden)) return;
  if (remainingPolls <= 1) {
    pollTimer = window.setTimeout(() => {
      pollTimer = null;
      void connectStream();
    }, intervalMs);
  } else {
    pollTimer = window.setTimeout(() => {
      pollTimer = null;
      void pollSyncState(intervalMs, remainingPolls - 1);
    }, intervalMs);
  }
}

function scheduleReconnect() {
  if (listeners.size === 0 || (typeof document !== 'undefined' && document.hidden)) {
    setStatus('idle');
    return;
  }
  if (reconnectTimer !== null) return;
  setStatus('reconnecting');
  const wait = backoffMs;
  backoffMs = Math.min(20_000, Math.round(backoffMs * 1.6));
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    void connectStream();
  }, wait);
}

async function connectStream() {
  if (listeners.size === 0) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  const merchantId = getMerchantId();
  const token = getMerchantToken();
  if (!merchantId || !token) {
    setStatus('idle');
    return;
  }
  if (authBlockedToken && authBlockedToken === token) {
    setStatus('idle');
    return;
  }
  authBlockedToken = null;
  if (activeMerchantId !== merchantId) {
    activeMerchantId = merchantId;
    lastVersion = 0;
  }
  stopStream();

  const ac = new AbortController();
  controller = ac;
  let shouldReconnect = true;

  try {
    const res = await fetch(`${API_BASE}/merchants/me/sync/stream`, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'X-Merchant-Id': merchantId,
        'X-Merchant-Token': token,
        'X-Device-Id': deviceId(),
        'X-Kuota-Client': 'app',
        'X-App-Version-Code': String(getAppVersionCode())
      },
      signal: ac.signal
    });
    if (res.status === 503) {
      const body = await res.json().catch(() => null);
      const pollMs = Math.max(3000, Math.min(15_000, Number(body?.poll_interval_ms) || 5000));
      shouldReconnect = false;
      setStatus('live');
      pollTimer = window.setTimeout(() => {
        pollTimer = null;
        void pollSyncState(pollMs, 6);
      }, pollMs);
      return;
    }
    if (res.status === 429) {
      const retryAfterSec = Math.max(30, Number(res.headers.get('retry-after') || 120));
      backoffMs = Math.min(180_000, retryAfterSec * 1000);
      throw new Error('SSE HTTP 429');
    }
    if (res.status === 401 || res.status === 403) {
      // Evita bucles infinitos de 401: intenta un único refresh y, si el token fue revocado, detiene el reconector.
      const outcome = await tryRefreshMerchantToken();
      if (outcome === 'REFRESHED') {
        backoffMs = 500;
        return;
      }
      if (outcome === 'INVALID') {
        authBlockedToken = token;
        shouldReconnect = false;
        setStatus('idle');
        return;
      }
      throw new Error(`SSE HTTP ${res.status}`);
    }
    if (!res.ok || !res.body) {
      throw new Error(`SSE HTTP ${res.status}`);
    }

    backoffMs = 1500;
    setStatus('live');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let currentEvent = 'message';

    while (!ac.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line === '') {
          currentEvent = 'message';
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
          continue;
        }
        if (line.startsWith('data:')) {
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try {
            const payload = JSON.parse(raw);
            if (currentEvent === 'connected') {
              const serverVer = Number(payload?.version || 0);
              if (lastVersion > 0 && serverVer > lastVersion && payload?.last_event) {
                dispatchEvent(payload.last_event as MerchantSyncEvent, merchantId);
              } else if (serverVer > lastVersion) {
                lastVersion = serverVer;
              }
            } else if (currentEvent === 'sync' && payload?.topic) {
              dispatchEvent(payload as MerchantSyncEvent, merchantId);
            }
          } catch {
            /* ignorar trama malformada */
          }
        }
      }
    }
  } catch {
    if (ac.signal.aborted) return;
  } finally {
    if (controller === ac) {
      controller = null;
      if (shouldReconnect) scheduleReconnect();
    }
  }
}

function bindLifecycle() {
  if (lifecycleBound || typeof window === 'undefined') return;
  lifecycleBound = true;
  const onVisible = () => {
    if (document.hidden) {
      stopStream();
      setStatus('idle');
    } else if (listeners.size > 0) {
      backoffMs = 1500;
      void connectStream();
    }
  };
  const onOnline = () => {
    if (listeners.size > 0 && !document.hidden) {
      backoffMs = 1500;
      void connectStream();
    }
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onOnline);
}

/** Suscribe un componente React a cambios en vivo hechos desde /studio, /t/:slug, agentes o la app móvil. */
export function useMerchantSync(
  topics: readonly MerchantSyncTopic[],
  onSync: (ev: MerchantSyncEvent) => void,
  enabled = true
) {
  const cbRef = useRef(onSync);
  useEffect(() => {
    cbRef.current = onSync;
  }, [onSync]);
  const topicsKey = topics.join(',');

  useEffect(() => {
    if (!enabled) return;
    bindLifecycle();
    const allowed = new Set(topicsKey.split(',').filter(Boolean));
    let debounceTimer: number | null = null;
    let pendingEv: MerchantSyncEvent | null = null;

    const handler: SyncListener = (ev) => {
      if (allowed.size > 0 && !allowed.has(ev.topic)) return;
      pendingEv = ev;
      if (debounceTimer !== null) return;
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        if (pendingEv) cbRef.current(pendingEv);
        pendingEv = null;
      }, 120);
    };

    listeners.add(handler);
    if (!controller && reconnectTimer === null) {
      void connectStream();
    }

    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      listeners.delete(handler);
      if (listeners.size === 0) {
        stopStream();
        setStatus('idle');
      }
    };
  }, [topicsKey, enabled]);
}

function subscribeStatus(onStoreChange: () => void): () => void {
  const fn: StatusListener = () => onStoreChange();
  statusListeners.add(fn);
  return () => {
    statusListeners.delete(fn);
  };
}

function getStatusSnapshot(): 'live' | 'reconnecting' | 'idle' {
  return currentStatus;
}

export function useMerchantSyncStatus(): 'live' | 'reconnecting' | 'idle' {
  return useSyncExternalStore(subscribeStatus, getStatusSnapshot, getStatusSnapshot);
}
