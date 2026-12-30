// Kuota Payments desde la app: sesión corta con PIN ligada a este dispositivo,
// confirmación con PIN cuando el backend la pide (STEP_UP_REQUIRED) e
// idempotencia en la creación de cobros.
import { Capacitor } from '@capacitor/core';
import { forgetBiometric } from '../services/biometricPin';
import { buildPlayIntegrityHeaders } from '../services/playIntegrity';
import { ApiError, apiRequest, getMerchantId, setMerchantId, setMerchantToken, setRefreshToken, setProviderId, setProviderToken } from './client';

// ------------------------------------------------------------- dispositivo
const DEVICE_KEY = 'kuota.device_id';
let memoryDeviceId: string | null = null;

function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Identificador estable de esta instalación (no es un secreto: la sesión exige el PIN). */
export function deviceId(): string {
  try {
    const stored = localStorage.getItem(DEVICE_KEY);
    if (stored && /^[A-Za-z0-9_-]{16,64}$/.test(stored)) return stored;
  } catch {
    /* almacenamiento no disponible */
  }
  memoryDeviceId ??= randomHex(16);
  try {
    localStorage.setItem(DEVICE_KEY, memoryDeviceId);
  } catch {
    /* se usa el de memoria */
  }
  return memoryDeviceId;
}

function deviceLabel(): string {
  if (Capacitor.isNativePlatform()) return `App Kuota (${Capacitor.getPlatform() === 'android' ? 'Android' : Capacitor.getPlatform()})`;
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iPhone' : /Windows/i.test(ua) ? 'Windows' : /Mac/i.test(ua) ? 'Mac' : 'Web';
  return `Navegador (${os})`;
}

// ------------------------------------------------------------- PIN
export interface PinPromptOptions {
  title: string;
  /** 'action': el resumen es la operación que se autoriza (queda en el consentimiento). */
  kind: 'session' | 'action';
  summary?: string | null;
  /** Verifica el PIN contra el backend; si lanza, el panel muestra el error y sigue abierto. */
  verify: (pin: string) => Promise<void>;
}
type PinHandler = (opts: PinPromptOptions) => Promise<void>;

let pinHandler: PinHandler | null = null;
/** Lo registra el PinPromptProvider (components/PinPrompt.tsx). */
export function setPinHandler(handler: PinHandler | null) {
  pinHandler = handler;
}

export class CancelledError extends Error {
  constructor() {
    super('Operación cancelada.');
    this.name = 'CancelledError';
  }
}
export const isCancelled = (e: unknown) => e instanceof CancelledError;

function askPin(opts: PinPromptOptions): Promise<void> {
  if (!pinHandler) return Promise.reject(new ApiError(0, 'NO_PIN_UI', 'No se pudo pedir el PIN.'));
  return pinHandler(opts);
}

/** Abre el teclado seguro A7 de 6 dígitos para confirmar una operación sensible (ej. cuenta de abono F5/P6). */
export function promptPin(opts: PinPromptOptions): Promise<void> {
  return askPin(opts);
}

// ------------------------------------------------------------- sesión
// Solo en memoria: al cerrar la app se pide el PIN otra vez (sesiones cortas).
let session: { token: string; expiresAt: number } | null = null;
let opening: Promise<void> | null = null;
let hydrating: Promise<boolean> | null = null;

/** Hidrata en memoria la sesión de cobros al iniciar sesión (evita volver a pedir el PIN al tocar Cobrar). */
export function hydratePosSession(token?: string | null, expiresAtIso?: string | null) {
  if (!token) return;
  const exp = expiresAtIso ? Date.parse(expiresAtIso) : Date.now() + 15 * 60_000;
  if (Number.isFinite(exp) && exp > Date.now()) {
    session = { token, expiresAt: exp };
  }
}

/** Abre o renueva silenciosamente la sesión de cobros usando la credencial cifrada del dispositivo (sin pedir PIN). */
async function tryHydrateSessionFromDevice(): Promise<boolean> {
  if (!getMerchantId()) return false;
  if (hydrating) return hydrating;
  hydrating = (async () => {
    try {
      const r = await apiRequest<{ access_token: string; expires_at: string }>('/auth/sessions/from-device', {
        method: 'POST',
        body: '{}'
      });
      if (r?.access_token) {
        hydratePosSession(r.access_token, r.expires_at);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      hydrating = null;
    }
  })();
  return hydrating;
}

const authHeaders = (): Record<string, string> => ({
  Authorization: `Bearer ${session?.token ?? ''}`,
  'X-Device-Id': deviceId()
});

/** Verifica el PIN en el servidor y deja abierta la sesión de cobros (también lo usa el registro de huella). */
export async function openSessionWithPin(pin: string): Promise<void> {
      const piHeaders = await buildPlayIntegrityHeaders('AUTH_SESSION');
      const r = await apiRequest<{ access_token: string; expires_at: string; identity_token?: string; refresh_token?: string; provider?: { provider_id: string; provider_token: string } | null }>('/auth/sessions', {
        method: 'POST',
        headers: piHeaders,
        body: JSON.stringify({ pin, device_id: deviceId(), device_label: deviceLabel() })
      });
      // Cada inicio de sesión rota el token de identidad del dispositivo: hay que guardar el nuevo.
      if (r.identity_token) setMerchantToken(r.identity_token);
      if (r.refresh_token) setRefreshToken(r.refresh_token);
      // El servidor rota también el token del Provider en cada sesión: si no se guarda el nuevo, el perfil Provider
      // recibe 401 al cambiar de perfil y se cierra toda la sesión.
      if (r.provider?.provider_id && r.provider.provider_token) {
        setProviderId(r.provider.provider_id);
        setProviderToken(r.provider.provider_token);
      }
      session = { token: r.access_token, expiresAt: Date.parse(r.expires_at) };
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('kuota:payments-session'));
}

function openSession(summary = 'Para cobrar con Kuota confirmamos que eres tú.'): Promise<void> {
  opening ??= askPin({
    title: 'Ingresa tu PIN',
    kind: 'session',
    summary,
    verify: openSessionWithPin
  }).finally(() => {
    opening = null;
  });
  return opening;
}

/**
 * Perfil Provider: Kuota Payments es de la persona. Si este dispositivo aún no tiene la cuenta de
 * cobros (proveedor registrado solo como proveedor), se abre con su PIN: el servidor la crea con su
 * mismo RUC, teléfono y clave, y deja abierta la sesión de cobros. Después vende igual que el Emprendedor.
 */
export function ensurePaymentsAccountForProvider(): Promise<void> {
  if (getMerchantId()) return Promise.resolve();
  return askPin({
    title: 'Ingresa tu PIN',
    kind: 'session',
    summary: 'Para vender con Kuota Payments confirmamos que eres tú.',
    verify: async (pin) => {
      const r = await apiRequest<{ merchant_id: string; access_token: string; expires_at: string; identity_token: string }>(
        '/providers/payments/session',
        { method: 'POST', body: JSON.stringify({ pin, device_id: deviceId(), device_label: deviceLabel() }) }
      );
      setMerchantId(r.merchant_id);
      setMerchantToken(r.identity_token);
      if ((r as any).refresh_token) setRefreshToken((r as any).refresh_token);
      session = { token: r.access_token, expiresAt: Date.parse(r.expires_at) };
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('kuota:payments-session'));
    }
  });
}

/** Descarta la sesión de cobros en memoria: la próxima operación con dinero vuelve a pedir el PIN. */
export function forgetSession() {
  session = null;
}

/** Bloqueo de la app: descarta la sesión en memoria y pide el PIN (se verifica en el servidor). */
export function unlockWithPin(): Promise<void> {
  session = null;
  return openSession('Para abrir Kuota confirma que eres tú.');
}

export async function logout() {
  if (!session) return;
  try {
    await apiRequest('/auth/sessions/current', { method: 'DELETE', headers: authHeaders() });
  } finally {
    session = null;
  }
}

const SESSION_CODES = new Set(['SESSION_REQUIRED', 'SESSION_EXPIRED', 'SESSION_REVOKED', 'DEVICE_MISMATCH']);

/** Sin sesión vigente en una consulta de fondo (silent): falla sin pedir el PIN. */
async function secureRequest<T>(endpoint: string, options: RequestInit & { silent?: boolean } = {}, attempt = 0): Promise<T> {
  if (!session || session.expiresAt - Date.now() < 15_000) {
    const hydrated = await tryHydrateSessionFromDevice();
    if (!hydrated) {
      if (options.silent) throw new ApiError(401, 'SESSION_REQUIRED', 'Sesión vencida.');
      await openSession();
    }
  }
  const { silent: _silent, ...init } = options;
  try {
    return await apiRequest<T>(endpoint, { ...init, headers: { ...(init.headers as Record<string, string>), ...authHeaders() } });
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    if (SESSION_CODES.has(e.code) && attempt === 0 && !options.silent) {
      session = null;
      return secureRequest<T>(endpoint, options, attempt + 1);
    }
    const stepUp = e.code === 'STEP_UP_REQUIRED' ? e.data?.error?.step_up : null;
    if (stepUp?.summary && attempt < 2) {
      let grant = '';
      await askPin({
        title: 'Confirma con tu PIN',
        kind: 'action',
        summary: stepUp.summary,
        verify: async (pin) => {
          const r = await apiRequest<{ step_up_token: string }>('/auth/step-up', {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ pin, action: stepUp.action, params: stepUp.params })
          });
          grant = r.step_up_token;
        }
      });
      return secureRequest<T>(endpoint, { ...options, headers: { ...(options.headers as Record<string, string>), 'X-Step-Up-Token': grant } }, attempt + 1);
    }
    throw e;
  }
}

// ------------------------------------------------------------- tipos
export type LinkStatus = 'DRAFT' | 'ACTIVE' | 'ON_HOLD' | 'PAID' | 'CANCELLED' | 'EXPIRED';

export type SettlementStatus =
  | 'SETTLED'
  | 'PENDING_SETTLEMENT'
  | 'CANCELLED'
  | 'FAILED'
  | 'EXPIRED'
  | 'UNPAID';

export interface PaymentLink {
  id: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  currency: string;
  concept: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  status: LinkStatus;
  expires_at: string;
  created_at: string;
  paid_at: string | null;
  settled_at: string | null;
  settlement_status?: SettlementStatus;
  settlement_eta_at?: string | null;
  settlement_overdue?: boolean;
  settlement_window_ms?: number;
  settlement_calendar_mode?: string;
  settlement_sla_note?: string;
  last_attempt_failed?: boolean;
  last_attempt_reason?: string | null;
  url: string | null;
  code?: string;
  /** Código de 360pay para pagar en bancos y agentes. */
  payment_code?: string | null;
  risk?: { decision: 'APPROVE' | 'REVIEW' };
}

export interface PosOverviewResponse {
  today_paid_cents: number;
  pending_48h_cents: number;
  counts: { ACTIVE: number; PAID: number; EXPIRED: number; CANCELLED: number; ON_HOLD: number };
  items: PaymentLink[];
}

export interface PosLinkDetailResponse {
  link: PaymentLink;
  customer_history: { total_links: number; paid_links: number; punctuality_pct: number };
  reminders: Array<{ id: string; schedule_kind: string; scheduled_at: string; sent_at?: string | null; status: string }>;
  refunds: Array<{ id: string; amount_cents: number; kind: string; reason?: string | null; status: string; mode: string; created_at: string }>;
  refunded_cents: number;
  refundable_cents: number;
  disputes: Array<{ id: string; reason: string; evidence_note?: string | null; status: string; created_at: string }>;
}

export interface PublicLink {
  code: string;
  sandbox?: boolean;
  verified?: boolean;
  merchant: { name: string; verification: 'VERIFIED' | 'BASIC'; ruc_masked: string | null; city: string | null; avatar_url?: string | null };
  concept: string | null;
  amount_cents: number;
  currency: string;
  expires_at: string;
  payment_code?: string | null;
}

export interface PaymentLimits {
  tier: 'BASIC' | 'EXTENDED';
  tier_label: string;
  tier_max: LimitValues;
  own: LimitValues;
  per_tx_cents: number;
  daily_cents: number;
  daily_count: number;
  step_up_over_cents: number;
  cooldown_until: string | null;
  pending: (LimitValues & { effective_at: string }) | null;
  usage_today: { count: number; amount_cents: number };
}

export interface LimitValues {
  per_tx_cents: number;
  daily_cents: number;
  daily_count: number;
}

export interface LinkedDevice {
  ref: string;
  id_suffix: string;
  label: string;
  current: boolean;
  first_seen_at: string;
  last_seen_at: string;
  cooldown_until: string | null;
}

export interface SecurityAlert {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  created_at: string;
}

/** Clave nueva por intento de cobro: si la red falla y se reintenta, no se duplica. */
export const newIdempotencyKey = () => randomHex(16);

// ------------------------------------------------------------- API
export const paymentsApi = {
  /** Hidrata silenciosamente la sesión de cobros POS con la credencial del dispositivo (sin pedir PIN al pulsar Cobrar). */
  ensurePosSession: async () => {
    if (session && session.expiresAt - Date.now() >= 15_000) return;
    await tryHydrateSessionFromDevice();
  },
  createLink: async (data: { amount_cents: number; concept?: string; product_id?: string; quantity?: number }, idempotencyKey: string) => {
    const piHeaders = await buildPlayIntegrityHeaders('CREATE_LINK');
    return secureRequest<PaymentLink>('/payment-links', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey, ...piHeaders },
      body: JSON.stringify(data)
    });
  },
  syncLink360Pay: (id: string) =>
    secureRequest<{ synced: boolean; remote_status: string | null; credited: boolean; link: PaymentLink }>(
      `/payment-links/${id}/sync-360pay`,
      { method: 'POST' }
    ),
  setCustomer: (id: string, data: { customer_name?: string; customer_phone?: string; customer_email?: string }) =>
    secureRequest<{ success: boolean }>(`/payment-links/${id}/customer`, {
      method: 'PATCH',
      body: JSON.stringify(data)
    }),
  issueLink: (id: string) => secureRequest<PaymentLink & { url: string; code: string }>(`/payment-links/${id}/issue`, { method: 'POST' }),
  cancelLink: (id: string) => secureRequest<PaymentLink>(`/payment-links/${id}/cancel`, { method: 'POST' }),
  getLink: (id: string) => secureRequest<PaymentLink>(`/payment-links/${id}`),
  getOverview: () => secureRequest<PosOverviewResponse>('/payment-links/overview'),
  getDetail: (id: string) => secureRequest<PosLinkDetailResponse>(`/payment-links/${id}/detail`),
  scheduleReminders: (id: string, schedule_kind: 'AUTO_PAIR' | 'MANUAL' = 'AUTO_PAIR') =>
    secureRequest<{ reminders: any[]; whatsapp_url: string }>(`/payment-links/${id}/reminders`, {
      method: 'POST',
      body: JSON.stringify({ schedule_kind })
    }),
  refundLink: (id: string, data: { amount_cents?: number; reason?: string }) =>
    secureRequest<{ id: string; amount_cents: number; kind: string; remaining_cents: number; status: string }>(`/payment-links/${id}/refund`, {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  openDispute: (id: string, data: { reason?: string; evidence_note?: string }) =>
    secureRequest<{ id: string; status: string }>(`/payment-links/${id}/dispute`, {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  createBulkLinks: (rows: Array<{ customer_name?: string; customer_phone?: string; amount_cents: number; concept?: string }>) =>
    secureRequest<{ created: number; errors: number; results: any[] }>('/payment-links/bulk', {
      method: 'POST',
      body: JSON.stringify({ rows })
    }),
  verifyIntegrity: (data: { rooted: boolean; emulator: boolean; integrity_token?: string }) =>
    secureRequest<{ check_id: string; verdict: string; allow_pos_charges: boolean; message: string }>('/auth/integrity/verify', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  /** Consulta de fondo del estado: nunca abre el pedido de PIN. */
  /** Lista de links del comercio; solo con sesión de cobros abierta (no pide el PIN). */
  listLinks: (silent = true) => secureRequest<{ data: PaymentLink[] }>('/payment-links', { silent }),
  pollLink: (id: string) => secureRequest<PaymentLink>(`/payment-links/${id}`, { silent: true }),

  getLimits: () => secureRequest<PaymentLimits>('/merchants/me/payments/limits'),
  updateLimits: (values: LimitValues) =>
    secureRequest<PaymentLimits>('/merchants/me/payments/limits', { method: 'PUT', body: JSON.stringify(values) }),
  cancelPendingLimits: () => secureRequest<PaymentLimits>('/merchants/me/payments/limits/pending', { method: 'DELETE' }),
  getDevices: () => secureRequest<{ data: LinkedDevice[] }>('/merchants/me/payments/devices'),
  /** Una sola sesión por cuenta: cierra la sesión en todos los demás dispositivos. */
  closeOtherSessions: () => secureRequest<{ success: boolean; sessions_closed: number }>('/auth/sessions/others/close', { method: 'POST' }),
  revokeDevice: (ref: string) => secureRequest<{ success: boolean }>(`/merchants/me/payments/devices/${encodeURIComponent(ref)}`, { method: 'DELETE' }),
  getAlerts: () => secureRequest<{ data: SecurityAlert[] }>('/merchants/me/payments/alerts'),
  changePin: async (current_pin: string, new_pin: string) => {
    const r = await secureRequest<{ success: boolean; sessions_closed: number; cooldown_until: string }>('/auth/pin/change', {
      method: 'POST',
      body: JSON.stringify({ current_pin, new_pin })
    });
    // La huella guardaba el PIN anterior: ya no sirve y hay que registrarla de nuevo.
    await forgetBiometric();
    return r;
  },

  // Lado del pagador (sin sesión)
  getPublicLink: (code: string) => apiRequest<PublicLink>(`/payment-links/public/${encodeURIComponent(code)}`),
  /** Simulador de la página de pago de 360pay (solo desarrollo). */
  sandboxPay: (code: string, method: 'YAPE' | 'PLIN' | 'CARD' = 'YAPE') =>
    apiRequest<{ webhook: { status: string; reason: string | null } }>('/sandbox/360pay/pay', {
      method: 'POST',
      body: JSON.stringify({ code, method })
    }),
  /** Simula liquidación al proveedor (solo desarrollo, ventana 5 min por defecto). */
  sandboxSettle: (window_ms?: number) =>
    apiRequest<{ ok: boolean; settled: number; window_ms: number; cutoff: string }>('/dev/settle-pending', {
      method: 'POST',
      body: JSON.stringify({ window_ms })
    })
};
