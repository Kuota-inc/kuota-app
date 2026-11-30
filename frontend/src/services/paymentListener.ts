// Detección automática de abonos Yape/Plin a partir de las notificaciones del celular.
//
// Dos condiciones para estar ACTIVO:
//   1. Permiso de Android "Acceso a notificaciones" concedido a Kuota (lo da la persona en Ajustes).
//   2. Preferencia encendida (interruptor de Perfil).
// Cada notificación de pago reconocida registra una venta DECLARADA (no verificada) en la cuenta:
// una notificación no es un comprobante, así que no suma como venta verificada.
import { Capacitor } from '@capacitor/core';
import { ApiError, api, getMerchantId } from '../api/client';
import { KuotaNotifications } from '../plugins/kuotaNotifications';
import { parsePaymentNotification, noticeClientId } from './paymentNotification';
import { createSalesQueue, type QueuedSale } from './salesQueue';
import { isListenerPreferred, onSettingsChange, setListenerPreferred } from './appSettings';
import { track } from '../lib/analytics';

export type ListenerStatus = 'UNSUPPORTED' | 'NO_PERMISSION' | 'OFF' | 'ACTIVE';

let granted = false;
let handle: { remove: () => void } | null = null;
let onCaptured: ((info: { count: number }) => void) | null = null;
const subscribers = new Set<() => void>();


// La cola pertenece a una cuenta: si en este teléfono entra otra persona, los avisos pendientes de la anterior se
// descartan (no se pueden enviar a la cuenta equivocada).
const QUEUE_KEY = 'kuota.sales.queue';
const OWNER_KEY = 'kuota.sales.queue.owner';
function ownQueue(): boolean {
  const me = getMerchantId();
  if (!me) return false;
  try {
    const owner = localStorage.getItem(OWNER_KEY);
    if (owner && owner !== me) localStorage.removeItem(QUEUE_KEY);
    localStorage.setItem(OWNER_KEY, me);
  } catch {
    /* sin almacenamiento */
  }
  return true;
}

/** Borra los avisos que esperan envío (al cerrar la cuenta). */
export function clearPendingSales() {
  try {
    localStorage.removeItem(QUEUE_KEY);
    localStorage.removeItem(OWNER_KEY);
  } catch {
    /* sin almacenamiento */
  }
}

// Cola en el teléfono: si no hay red o sesión, el aviso espera y se reenvía solo. La deduplicación real la hace el
// servidor por client_id (estable por aviso), no el teléfono.
const queue = createSalesQueue({
  storage: {
    getItem: (k) => {
      try { return localStorage.getItem(k); } catch { return null; }
    },
    setItem: (k, v) => {
      try { localStorage.setItem(k, v); } catch { /* sin almacenamiento: se reintenta con lo que haya en memoria */ }
    }
  },
  send: async (batch: Omit<QueuedSale, 'queued_at' | 'attempts'>[]) => {
    try {
      const res = await api.ingestSales(
        batch.map(({ client_id, source, amount_cents, payer_name, operation_ref, device_ts }) => ({
          client_id, source, amount_cents, payer_name, operation_ref, device_ts
        }))
      );
      return res.results;
    } catch (e) {
      // 4xx de formato (no 401/408/429): el lote nunca va a ser válido, se descarta para no atascar la cola.
      if (e instanceof ApiError && e.status >= 400 && e.status < 500 && ![401, 403, 408, 429].includes(e.status)) {
        throw Object.assign(e, { retry: false });
      }
      throw e;
    }
  }
});

async function flushQueue() {
  if (!ownQueue()) return;
  const report = await queue.flush().catch(() => null);
  if (report && report.created > 0) {
    track('listener_sales_captured', { count: report.created });
    onCaptured?.({ count: report.created });
  }
}

const emit = () => subscribers.forEach((fn) => fn());
export const onListenerChange = (fn: () => void) => {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
};
export const setCaptureHandler = (fn: typeof onCaptured) => {
  onCaptured = fn;
};

export function listenerStatus(): ListenerStatus {
  if (!Capacitor.isNativePlatform()) return 'UNSUPPORTED';
  if (!granted) return 'NO_PERMISSION';
  return isListenerPreferred() ? 'ACTIVE' : 'OFF';
}

function detach() {
  handle?.remove();
  handle = null;
}

async function attach() {
  if (handle) return;
  handle = await KuotaNotifications.addListener('notificationCaptured', (data) => {
    if (!isListenerPreferred()) return;
    const parsed = parsePaymentNotification({ appPackage: data.appPackage, title: data.title, text: data.text });
    // Solo abonos recibidos. Egresos (Yapeaste, pagaste…) y avisos ambiguos no son ventas: se ignoran.
    if (parsed.kind !== 'INCOMING' || parsed.amountCents <= 0) return;
    if (!ownQueue()) return;
    const postTime = data.postTime && data.postTime > 0 ? data.postTime : Date.now();
    queue.enqueue({
      client_id: noticeClientId(data.appPackage ?? '', postTime, data.title ?? '', data.text ?? ''),
      source: parsed.source,
      amount_cents: parsed.amountCents,
      payer_name: parsed.payerName,
      operation_ref: parsed.operationRef,
      app_package: data.appPackage ?? null,
      device_ts: new Date(postTime).toISOString()
    });
    void flushQueue();
  });
  startFlushTriggers();
}

let triggersOn = false;
function startFlushTriggers() {
  if (triggersOn || typeof window === 'undefined') return;
  triggersOn = true;
  window.addEventListener('online', () => void flushQueue());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void flushQueue();
  });
  setInterval(() => void flushQueue(), 60_000);
}

/** Vuelve a leer el permiso del sistema y ajusta la suscripción. Llamar al abrir y al volver a la app. */
export async function refreshListener(): Promise<ListenerStatus> {
  if (!Capacitor.isNativePlatform()) return 'UNSUPPORTED';
  try {
    granted = (await KuotaNotifications.checkPermission()).granted;
  } catch {
    granted = false;
  }
  if (granted && isListenerPreferred()) {
    await attach();
    void flushQueue();
  } else detach();
  emit();
  return listenerStatus();
}

/** Enciende: sin permiso abre los ajustes de Android; con permiso, activa. */
export async function enableListener(): Promise<'ACTIVE' | 'NEEDS_PERMISSION'> {
  setListenerPreferred(true);
  await refreshListener();
  if (!granted) {
    await KuotaNotifications.openSettings().catch(() => {});
    return 'NEEDS_PERMISSION';
  }
  return 'ACTIVE';
}

export async function disableListener() {
  setListenerPreferred(false);
  await refreshListener();
}

onSettingsChange(() => {
  void refreshListener();
});
