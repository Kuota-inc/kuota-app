// Kuota Payments desde la app: sesión corta con PIN ligada a este dispositivo,
// confirmación con PIN cuando el backend la pide (STEP_UP_REQUIRED) e
// idempotencia en la creación de cobros.
import { Capacitor } from '@capacitor/core';
import { forgetBiometric } from '../services/biometricPin';
import { integrityHeaders } from '../services/playIntegrity';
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

// ------------------------------------------------------------- sesión
// Solo en memoria: al cerrar la app se pide el PIN otra vez (sesiones cortas).
let session: { token: string; expiresAt: number } | null = null;
let opening: Promise<void> | null = null;

const authHeaders = (): Record<string, string> => ({
  Authorization: `Bearer ${session?.token ?? ''}`,
  'X-Device-Id': deviceId()
});

/** Verifica el PIN en el servidor y deja abierta la sesión de cobros (también lo usa el registro de huella). */
export async function openSessionWithPin(pin: string): Promise<void> {
      const r = await apiRequest<{ access_token: string; expires_at: string; identity_token?: string; refresh_token?: string; provider?: { provider_id: string; provider_token: string } | null }>('/auth/sessions', {
        method: 'POST',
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
    if (options.silent) throw new ApiError(401, 'SESSION_REQUIRED', 'Sesión vencida.');
    await openSession();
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

export interface PublicLink {
  code: string;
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
  createLink: (data: { amount_cents: number; concept?: string }, idempotencyKey: string) =>
    secureRequest<PaymentLink>('/payment-links', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(data)
    }),
  issueLink: async (id: string) =>
    secureRequest<PaymentLink & { url: string; code: string }>(`/payment-links/${id}/issue`, { method: 'POST', headers: await integrityHeaders(getMerchantId(), 'LINK_ISSUE') }),
  cancelLink: (id: string) => secureRequest<PaymentLink>(`/payment-links/${id}/cancel`, { method: 'POST' }),
  getLink: (id: string) => secureRequest<PaymentLink>(`/payment-links/${id}`),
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

  /** Qué impide cerrar la cuenta (deudas, cobros por liquidar…). */
  getClosureCheck: () =>
    secureRequest<{ can_close: boolean; blockers: Array<{ code: string; message: string }> }>('/auth/account/closure-check'),
  /** Baja de cuenta: anonimiza tus datos personales. Exige el PIN. */
  closeAccount: async (current_pin: string, reason?: string) => {
    const r = await secureRequest<{ success: boolean; closed_at: string | null }>('/auth/account/close', {
      method: 'POST',
      body: JSON.stringify({ current_pin, confirm: true, reason: reason || undefined })
    });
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

export interface SettlementDay {
  day: string;
  count: number;
  gross_cents: number;
  fee_base_cents: number;
  igv_cents: number;
  net_cents: number;
  settled_cents: number;
  pending_cents: number;
  overdue_count: number;
}
export interface SettlementReport {
  from: string;
  to: string;
  totals: Omit<SettlementDay, 'day'>;
  by_day: SettlementDay[];
  payout_tracking: boolean;
}

export const getSettlementReport = (from: string, to: string) =>
  secureRequest<SettlementReport>(`/payment-links/settlement-report?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
