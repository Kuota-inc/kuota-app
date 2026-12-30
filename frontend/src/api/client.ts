import { Capacitor } from '@capacitor/core';
import { deviceId } from './payments';
import { vaultGet, vaultSet } from '../services/secureVault';
import { buildIntegrityPayload } from '../services/playIntegrity';

// URL del backend 100 % Rust (`kuota-server` en Railway): mismo origen cuando corre en web HTTPS
// o URL del backend Rust en producción para el APK nativo Capacitor.
function resolveDefaultApiBase(): string {
  if (
    typeof window !== 'undefined' &&
    !Capacitor.isNativePlatform() &&
    /^https?:$/i.test(window.location.protocol) &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1'
  ) {
    return `${window.location.origin}/api/v1`;
  }
  const envBase = (import.meta.env.VITE_API_BASE as string | undefined)?.trim();
  if (envBase) return envBase.replace(/\/+$/, '');
  return 'https://kuota-app-production.up.railway.app/api/v1';
}

export const API_BASE = resolveDefaultApiBase();
/** Origen del backend (sin /api/v1): sirve las páginas legales y el Libro de Reclamaciones. */
export const API_ORIGIN = (() => {
  try {
    return new URL(API_BASE).origin;
  } catch {
    return '';
  }
})();

/** URL oficial de Kuota Studio (escritorio web: tienda, catálogo, pedidos, conciliación y agentes IA MCP). */
export const KUOTA_STUDIO_URL = `${API_ORIGIN || 'https://kuota-studio.vercel.app'}/studio`;

// Sin timeout, un backend inalcanzable (celular fuera de la red) dejaría las
// pantallas cargando indefinidamente.
const TIMEOUT_MS = 10000;

/** Mensaje en español cuando el servidor no devuelve uno (HTML, vacío o proxy). */
function httpMessage(status: number): string {
  if (status === 404) return 'Esa función no está disponible por ahora. Actualiza la app e inténtalo de nuevo.';
  if (status === 401 || status === 403) return 'Tu sesión no es válida. Vuelve a iniciar sesión.';
  if (status === 429) return 'Demasiados intentos. Espera un momento e inténtalo otra vez.';
  if (status >= 500) return 'Kuota tuvo un problema. Inténtalo de nuevo en unos minutos.';
  return 'No pudimos completar la acción. Inténtalo de nuevo.';
}

/** Error de la API con el código del backend ({ error: { code, message } }). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly data: any;
  constructor(status: number, code: string, message: string, data: any = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

// Comercio registrado en este dispositivo. Sin él, el backend de desarrollo responde
// con la cuenta demo. Lo que protege los cobros es el PIN, no este identificador.
const MERCHANT_KEY = 'kuota.merchant_id';
let memoryMerchantId: string | null = null;

export function getMerchantId(): string | null {
  try {
    return localStorage.getItem(MERCHANT_KEY) ?? memoryMerchantId;
  } catch {
    return memoryMerchantId;
  }
}

// Token secreto de identidad de este dispositivo (el id del comercio no es un secreto).
// Vive en la bóveda cifrada (Android Keystore), nunca en localStorage.
const MERCHANT_TOKEN_KEY = 'kuota.merchant_token';
const MERCHANT_REFRESH_KEY = 'kuota.refresh_token';

export function getRefreshToken(): string | null {
  return vaultGet(MERCHANT_REFRESH_KEY);
}

export function setRefreshToken(token: string | null) {
  vaultSet(MERCHANT_REFRESH_KEY, token);
}

export function getMerchantToken(): string | null {
  return vaultGet(MERCHANT_TOKEN_KEY);
}

export function setMerchantToken(token: string | null) {
  vaultSet(MERCHANT_TOKEN_KEY, token);
}

export function setMerchantId(id: string | null) {
  memoryMerchantId = id;
  if (!id) {
    setMerchantToken(null);
    setRefreshToken(null);
  }
  try {
    if (id) localStorage.setItem(MERCHANT_KEY, id);
    else localStorage.removeItem(MERCHANT_KEY);
  } catch {
    /* almacenamiento no disponible: queda en memoria */
  }
}

// Proveedor registrado en este dispositivo. Permite al backend asociar cada paso
// del registro con el perfil correcto sin sesión de usuario.
const PROVIDER_KEY = 'kuota.provider_id';
let memoryProviderId: string | null = null;

export function getProviderId(): string | null {
  try {
    return localStorage.getItem(PROVIDER_KEY) ?? memoryProviderId;
  } catch {
    return memoryProviderId;
  }
}

// Token secreto del proveedor: también en la bóveda cifrada.
const PROVIDER_TOKEN_KEY = 'kuota.provider_token';

export function getProviderToken(): string | null {
  return vaultGet(PROVIDER_TOKEN_KEY);
}

export function setProviderToken(token: string | null) {
  vaultSet(PROVIDER_TOKEN_KEY, token);
}

export function setProviderId(id: string | null) {
  memoryProviderId = id;
  if (!id) setProviderToken(null);
  try {
    if (id) localStorage.setItem(PROVIDER_KEY, id);
    else localStorage.removeItem(PROVIDER_KEY);
  } catch {
    /* almacenamiento no disponible: queda en memoria */
  }
}

type RefreshOutcome = 'REFRESHED' | 'INVALID' | 'NETWORK';
let refreshing: Promise<RefreshOutcome> | null = null;

/** Rota el refresh token y actualiza el identity token en vault. Con timeout y diferenciación red vs revocado (P0-10). */
export async function tryRefreshMerchantToken(): Promise<RefreshOutcome> {
  if (refreshing) return refreshing;
  refreshing = (async (): Promise<RefreshOutcome> => {
    const rt = getRefreshToken();
    if (!rt) return 'INVALID';
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${API_BASE}/auth/token/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-App-Version-Code': String(getAppVersionCode()),
          'X-Device-Id': deviceId()
        },
        signal: controller.signal,
        body: JSON.stringify({ refresh_token: rt })
      });
      if (res.status === 401 || res.status === 403) return 'INVALID';
      if (!res.ok) return 'NETWORK';
      const data = await res.json().catch(() => null);
      if (!data?.identity_token) return 'INVALID';
      setMerchantToken(data.identity_token);
      if (data.refresh_token) setRefreshToken(data.refresh_token);
      return 'REFRESHED';
    } catch {
      return 'NETWORK';
    } finally {
      window.clearTimeout(timer);
      refreshing = null;
    }
  })();
  return refreshing;
}

export const CURRENT_APP_VERSION_CODE = 51;

let runtimeAppVersionCode = CURRENT_APP_VERSION_CODE;

/** Sincroniza el versionCode real reportado por el APK nativo (App.getInfo().build). */
export function setRuntimeAppVersionCode(code: number) {
  if (Number.isFinite(code) && code > 0) {
    runtimeAppVersionCode = Math.trunc(code);
  }
}

/** Devuelve el versionCode efectivo de esta app (nativo si ya se leyó, o el compilado). */
export function getAppVersionCode(): number {
  return runtimeAppVersionCode;
}

export interface AppUpdateNotice {
  mandatory: boolean;
  message: string;
  min_version_code?: number;
  latest_version_code?: number;
  latest_version_name?: string;
  download_url: string;
}

export interface ApiRequestOptions extends RequestInit {
  /** Timeout personalizado en ms para operaciones multimodales (Visión Lens / Voz IA). */
  timeoutMs?: number;
}

export async function apiRequest<T = any>(endpoint: string, options: ApiRequestOptions = {}, _retried = false): Promise<T> {
  const effectiveTimeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs >= 3000 ? options.timeoutMs : TIMEOUT_MS;
  const url = `${API_BASE}${endpoint}`;
  const merchantId = getMerchantId();
  const providerId = getProviderId();
  const hasBody = options.body !== undefined && options.body !== null;
  const headers: Record<string, string> = {
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    'X-App-Version-Code': String(getAppVersionCode()),
    'X-Kuota-Client': Capacitor.isNativePlatform() ? 'android-apk' : 'web-app',
    'X-Device-Id': deviceId(),
    ...(merchantId ? { 'X-Merchant-Id': merchantId } : {}),
    ...(getMerchantToken() ? { 'X-Merchant-Token': getMerchantToken() as string } : {}),
    ...(providerId ? { 'X-Provider-Id': providerId } : {}),
    ...(getProviderToken() ? { 'X-Provider-Token': getProviderToken() as string } : {}),
    ...((options.headers as Record<string, string>) || {})
  };
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), effectiveTimeoutMs);
  let fallbackTimer: number | undefined;

  try {
    const timeout = new Promise<never>((_, reject) => {
      fallbackTimer = window.setTimeout(
        () => reject(Object.assign(new Error('timeout'), { name: 'AbortError' })),
        effectiveTimeoutMs + 500
      );
    });
    const res = await Promise.race([fetch(url, { ...options, headers, signal: options.signal ?? controller.signal }), timeout]);
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 426 || data?.error?.code === 'APP_UPDATE_REQUIRED') {
        window.dispatchEvent(
          new CustomEvent<AppUpdateNotice>('kuota:app-update-required', {
            detail: {
              mandatory: true,
              message: data?.error?.message || 'Actualiza la app de Kuota para continuar operando con seguridad.',
              min_version_code: Number(data?.error?.min_version_code || 0) || undefined,
              latest_version_code: Number(data?.error?.latest_version_code || 0) || undefined,
              download_url: String(data?.error?.download_url || 'https://github.com/Kuota-inc/kuota-app/releases')
            }
          })
        );
      }
      throw new ApiError(res.status, data?.error?.code ?? `HTTP_${res.status}`, data?.error?.message || httpMessage(res.status), data);
    }
    return data as T;
  } catch (err: any) {
    // Solo fallas inesperadas (red o servidor); los 4xx son flujos que maneja la interfaz
    // (PIN, límites, confirmaciones). Sin el cuerpo: puede traer datos del comercio.
    // Reintento automático único ante cierres transitorios de HTTP/2 en Safari WebKit.
    const methodUpper = String(options.method || 'GET').toUpperCase();
    const retryableWebKitReset =
      !_retried &&
      !(err instanceof ApiError) &&
      err?.name !== 'AbortError' &&
      (methodUpper === 'GET' ||
        methodUpper === 'HEAD' ||
        endpoint.startsWith('/v2/otp/') ||
        endpoint.startsWith('/onboarding/') ||
        endpoint.startsWith('/auth/sessions'));
    if (retryableWebKitReset) {
      await new Promise((r) => window.setTimeout(r, 180));
      return apiRequest<T>(endpoint, options, true);
    }

    // El token de identidad venció o fue revocado en una sesión activa: volver al inicio de sesión.
    // Nunca disparar cierre de sesión falso durante /auth/* (ej. celular no registrado en Login).
    const isAuthAttempt = endpoint.startsWith('/auth/');
    const hasActiveMerchantSession = Boolean(merchantId || getMerchantToken());
    if (
      err instanceof ApiError &&
      endpoint !== '/providers/logout' &&
      !isAuthAttempt &&
      hasActiveMerchantSession &&
      (err.code === 'MERCHANT_AUTH_REQUIRED' || err.code === 'MERCHANT_NOT_FOUND')
    ) {
      if (!_retried && err.code === 'MERCHANT_AUTH_REQUIRED') {
        const outcome = await tryRefreshMerchantToken();
        if (outcome === 'REFRESHED') {
          return apiRequest<T>(endpoint, options, true);
        }
        if (outcome === 'NETWORK') {
          throw new ApiError(0, 'NETWORK', 'Sin conexión al renovar tu sesión. Intenta nuevamente en unos segundos.');
        }
      }
      window.dispatchEvent(new CustomEvent('kuota:logout', { detail: { scope: 'ALL' } }));
    }
    if (err instanceof ApiError && endpoint !== '/providers/logout' && err.code === 'PROVIDER_AUTH_REQUIRED') {
      window.dispatchEvent(new CustomEvent('kuota:logout', { detail: { scope: 'PROVIDER' } }));
    }
    if (err instanceof ApiError && err.code === 'BUYER_AUTH_REQUIRED') {
      window.dispatchEvent(new CustomEvent('kuota:buyer-logout'));
    }
    if (!(err instanceof ApiError) || err.status >= 500) {
      console.error(`API Call failed: ${endpoint}`, err?.code ?? err?.name ?? 'error');
    }
    if (!(err instanceof ApiError)) {
      throw new ApiError(0, 'NETWORK', 'No pudimos conectar con Kuota. Revisa tu conexión e inténtalo otra vez.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
  }
}

export interface Workshop {
  id: string;
  title: string;
  speaker: string;
  channel: string;
  seats_note: string;
  starts_at: string;
  free_for_clients: boolean;
  reminder_set: boolean;
}

export interface NotificationState {
  push_enabled: boolean;
  unread_count: number;
  workshop: Workshop;
}

export interface ContactLookup {
  phone_masked: string;
  registered: boolean;
  is_self: boolean;
  kind: 'EMPRENDEDOR' | 'PROVEEDOR' | null;
  display_name: string | null;
  verified: boolean;
  avatar_url: string | null;
}

export interface KycCapabilities {
  reniec_live: boolean;
  reniec_provider: string | null;
  ocr_live: boolean;
  ocr_provider: 'GEMINI_VISION' | 'OPENAI_VISION' | null;
  didit_live: boolean;
  local_face_match_mode?: 'OFF' | 'SHADOW' | 'PREFILTER' | string;
  face_match_enabled?: boolean;
  pay360_live: boolean;
  sandbox: boolean;
}

export interface DniScanResponse {
  ok: boolean;
  provider: 'GEMINI_VISION' | 'OPENAI_VISION' | 'LOCAL_ONLY';
  is_peruvian_dni: boolean;
  document_kind: 'DNI_AZUL' | 'DNI_ELECTRONICO' | 'CE' | 'UNKNOWN';
  dni_number: string | null;
  full_name: string | null;
  first_names: string | null;
  last_names: string | null;
  birth_date: string | null;
  expiry_date: string | null;
  is_expired: boolean;
  confidence: number;
  quality: {
    ok: boolean;
    issues: string[];
    guidance: string;
  };
  reniec: {
    checked: boolean;
    matched: boolean | null;
    official_full_name: string | null;
    source: string | null;
  };
  image_sha256: string;
}

export const api = {
  // Public
  getStats: () => apiRequest('/public/stats'),
  getBusinessCategories: () => apiRequest('/catalogs/business-categories'),
  getSeniorityRanges: () => apiRequest('/catalogs/seniority-ranges'),
  getProviderCategories: () => apiRequest('/catalogs/provider-categories'),
  getProviderSeniorityRanges: () => apiRequest('/catalogs/provider-seniority-ranges'),

  // Onboarding (APK-055: device_id real del dispositivo y versiones 2026.3)
  createSession: (role: 'MERCHANT' | 'PROVIDER' | 'BUYER') =>
    apiRequest('/onboarding/sessions', {
      method: 'POST',
      body: JSON.stringify({
        role,
        device_id: deviceId(),
        accepted_terms_version: '2026.3',
        accepted_privacy_version: '2026.3'
      })
    }),
  lookupDni: (dni: string) => apiRequest<{
    dni: string;
    full_name: string;
    nombres?: string;
    apellido_paterno?: string;
    apellido_materno?: string;
    verified?: boolean;
    source?: string;
  }>(`/onboarding/reniec/${dni}`),
  getKycCapabilities: () => apiRequest<KycCapabilities>('/onboarding/kyc-capabilities'),
  scanDniDocument: (data: { dni_front: string; dni_back?: string; doc_type?: 'DNI' | 'CE' }) =>
    apiRequest<DniScanResponse>('/onboarding/dni/scan', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  startMerchantSelfKyc: () =>
    apiRequest<{
      request_id?: string | null;
      status: string;
      provider: 'DIDIT' | 'DEMO' | 'SANDBOX';
      url: string | null;
      verification_url?: string | null;
      reniec_live?: boolean;
      didit_live?: boolean;
    }>('/merchants/me/kyc/start', { method: 'POST' }),
  submitMerchantSelfKycDocs: (data: {
    dni_front?: string;
    dni_back?: string;
    selfie?: string;
    dni_number?: string;
    full_name?: string;
    reference?: 'DNI_CARD' | 'RENIEC_PHOTO';
    biometric_consent_accepted?: boolean;
    biometric_notice_version?: string;
    biometric_face_consent?: boolean;
    biometric_consent_version?: string;
  }) =>
    apiRequest<{
      status: string;
      request_id: string;
      kyc_status: string;
      reniec_verified?: boolean;
      requires_didit_liveness?: boolean;
      face_match_band?: 'PASS_MATCH' | 'GRAY_ZONE' | 'FAIL_MISMATCH' | 'RETRY_CAPTURE' | 'WORKER_ERROR' | null;
      face_action_hint?: 'RETRY_SELFIE' | 'WAIT_REVIEW';
      message?: string;
    }>('/merchants/me/kyc/documents', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  saveMerchantIdentity: (sessionId: string, data: { account_type?: 'PERSONAL' | 'BUSINESS'; ruc?: string; doc_type?: 'DNI' | 'CE'; dni: string; full_name: string; phone: string; whatsapp_opt_in?: boolean }) =>
    apiRequest(`/onboarding/sessions/${sessionId}/merchant-identity`, {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  getMerchantKycStatus: (requestId: string, sessionId: string) =>
    apiRequest(`/onboarding/merchant-kyc/${requestId}`, { headers: { 'x-session-id': sessionId } }),
  /** Inicia la verificación real (Didit). provider DEMO = flujo simulado de desarrollo. */
  startMerchantVerification: (requestId: string, sessionId: string) =>
    apiRequest<{ provider: 'DIDIT' | 'DEMO'; url: string | null; status: string }>(`/onboarding/merchant-kyc/${requestId}/verification`, { method: 'POST', headers: { 'x-session-id': sessionId } }),
  submitMerchantKycDocuments: (
    requestId: string,
    sessionId: string,
    data: {
      dni_front?: string;
      dni_back?: string;
      selfie?: string;
      biometric_consent_accepted?: boolean;
      biometric_notice_version?: string;
    }
  ) =>
    apiRequest(`/onboarding/merchant-kyc/${requestId}/documents`, {
      method: 'POST',
      headers: { 'x-session-id': sessionId },
      body: JSON.stringify(data)
    }),
  saveMerchantActivity: (sessionId: string, data: { category: string; seniority_range: string; business_name?: string }) =>
    apiRequest(`/onboarding/sessions/${sessionId}/merchant-activity`, {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  saveProducts: (sessionId: string, products: Array<{ name: string; price_cents: number; is_frequent?: boolean }>) =>
    apiRequest(`/onboarding/sessions/${sessionId}/products`, {
      method: 'PUT',
      body: JSON.stringify({ products })
    }),
  completeOnboarding: (sessionId: string, data?: { business_name?: string; phone?: string }) =>
    apiRequest(`/onboarding/sessions/${sessionId}/complete`, {
      method: 'POST',
      body: JSON.stringify(data || {})
    }).then((res: any) => {
      if (res?.merchant_id) setMerchantId(res.merchant_id);
      if (res?.identity_token) setMerchantToken(res.identity_token);
      if (res?.refresh_token) setRefreshToken(res.refresh_token);
      return res;
    }),
  setSecurityPin: (sessionId: string, pin: string) =>
    apiRequest(`/onboarding/sessions/${sessionId}/security-pin`, {
      method: 'POST',
      body: JSON.stringify({ pin }),
      headers: { 'X-Device-Id': deviceId() }
    }).then((res: any) => {
      if (res?.identity_token) setMerchantToken(res.identity_token);
      if (res?.refresh_token) setRefreshToken(res.refresh_token);
      return res;
    }),

  // Merchant Dashboard
  getHome: () => apiRequest('/merchants/me/home'),
  getKuotearModal: () => apiRequest('/merchants/me/kuotear'),
  getWelcomeSummary: () => apiRequest('/merchants/me/welcome-summary'),
  getPlan: () => apiRequest('/merchants/me/plan'),
  setPlan: (plan: 'FREEMIUM' | 'BASIC' | 'PRO') => apiRequest('/merchants/me/plan', { method: 'POST', body: JSON.stringify({ plan }) }),
  getProducts: () => apiRequest('/merchants/me/products'),
  addProduct: (product: { name: string; price_cents: number; is_frequent?: boolean; barcode?: string | null; stock?: number | null }) =>
    apiRequest('/merchants/me/products', {
      method: 'POST',
      body: JSON.stringify(product)
    }),

  // Sales
  getSalesSummary: () => apiRequest('/merchants/me/sales/summary'),
  getSalesList: (filter?: string, query?: string) => {
    const params = new URLSearchParams();
    if (filter) params.append('source', filter);
    if (query) params.append('q', query);
    return apiRequest(`/merchants/me/sales?${params.toString()}`);
  },
  createManualSale: (amount_cents: number, concept: string) =>
    apiRequest('/merchants/me/sales', {
      method: 'POST',
      body: JSON.stringify({ amount_cents, concept, source: 'MANUAL' })
    }),
  simulateOcr: (data?: { amount_cents?: number; concept?: string; operation_ref?: string; source?: string }) =>
    apiRequest('/merchants/me/sales/ocr', {
      method: 'POST',
      body: data ? JSON.stringify(data) : undefined
    }),

  // Credit
  getCreditLine: () => apiRequest('/credit/line'),
  getCreditLevels: () => apiRequest('/credit/levels'),
  getActivePurchase: () => apiRequest('/credit/purchases/active'),
  simulatePlan: (purchase_cents: number, installments: number = 3) =>
    apiRequest('/credit/simulations', {
      method: 'POST',
      body: JSON.stringify({ purchase_cents, installments })
    }),
  payInstallment: (installmentId: string) =>
    apiRequest(`/credit/installments/${installmentId}/pay`, {
      method: 'POST'
    }),
  settlePurchase: (purchaseId: string) =>
    apiRequest(`/credit/purchases/${purchaseId}/settle`, {
      method: 'POST'
    }),

  // Foto de perfil: la ven quienes pagan o buscan al comercio por celular.
  setAvatar: (image: string) => apiRequest<{ avatar_url: string }>('/merchants/me/avatar', { method: 'PUT', body: JSON.stringify({ image }) }),
  removeAvatar: () => apiRequest<{ avatar_url: null }>('/merchants/me/avatar', { method: 'DELETE' }),
  // Lo mismo para un proveedor (si ya tiene cuenta de cobros, el servidor usa la misma foto en los dos perfiles).
  setProviderAvatar: (image: string) => apiRequest<{ avatar_url: string }>('/providers/avatar', { method: 'PUT', body: JSON.stringify({ image }) }),
  removeProviderAvatar: () => apiRequest<{ avatar_url: null }>('/providers/avatar', { method: 'DELETE' }),

  // ¿Este celular ya tiene cuenta Kuota? (el servidor limita las consultas y no devuelve datos de más)
  lookupContact: (phone: string) =>
    apiRequest<ContactLookup>('/merchants/me/contacts/lookup', { method: 'POST', body: JSON.stringify({ phone }) }),

  // Payment Links: cotización pública; el resto (con sesión y PIN) está en api/payments.ts
  quotePaymentLink: (amount_cents: number) =>
    apiRequest('/payment-links/quote', {
      method: 'POST',
      body: JSON.stringify({ amount_cents })
    }),

  // Provider & Business RUC Recognition (SUNAT)
  lookupBusinessByRuc: (ruc: string) => apiRequest(`/kyc/business-lookup/${ruc}`),
  confirmBusinessRegistration: (data: { session_id?: string; ruc: string; legal_rep_doc_type?: 'DNI' | 'CE'; legal_rep_dni?: string; whatsapp?: string }) =>
    apiRequest('/businesses/confirm', {
      method: 'POST',
      body: JSON.stringify(data)
    }).then((res: any) => {
      if (res?.provider_id) {
        setProviderId(res.provider_id);
        if (res.provider_token) setProviderToken(res.provider_token);
      }
      return res;
    }),
  getSunatStats: () => apiRequest('/kyc/sunat-stats'),
  lookupRuc: (ruc: string) => apiRequest(`/kyc/business-lookup/${ruc}`),
  startKycRequest: (data: { session_id?: string; ruc: string; legal_rep_dni: string; whatsapp: string }) =>
    apiRequest('/kyc/requests', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  getKycStatus: (requestId: string) => apiRequest(`/kyc/requests/${requestId}`),
  startProviderVerification: (requestId: string) =>
    apiRequest<{ provider: 'DIDIT' | 'DEMO'; url: string | null; status: string }>(`/kyc/requests/${requestId}/verification`, { method: 'POST' }),
  submitProviderKycDocuments: (requestId: string, data: { dni_front?: string; dni_back?: string; selfie?: string }) =>
    apiRequest(`/kyc/requests/${requestId}/documents`, {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  saveProviderActivity: (data: { category: string; seniority_range: string }) =>
    apiRequest('/providers/activity', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  reverseGeocode: (lat: number, lng: number) =>
    apiRequest('/geo/reverse', {
      method: 'POST',
      body: JSON.stringify({ lat, lng })
    }),
  lookupIpLocation: () => apiRequest('/geo/ip-lookup'),
  searchAddress: (query: string) => apiRequest(`/geo/search?q=${encodeURIComponent(query)}`),
  saveProviderLocation: (data: { lat: number; lng: number; address_line: string; district?: string }) =>
    apiRequest('/providers/location', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  getNotificationPreferences: () => apiRequest<NotificationState>('/merchants/me/notifications/preferences'),
  saveNotificationPreferences: (prefs: { push_enabled: boolean; workshop_reminder: boolean }) =>
    apiRequest<NotificationState>('/merchants/me/notifications/preferences', {
      method: 'PUT',
      body: JSON.stringify(prefs)
    }),
  markNotificationsSeen: () =>
    apiRequest<{ unread_count: number }>('/merchants/me/notifications/seen', { method: 'POST' }),
  saveProviderNotifications: (consent: string = 'GRANTED') =>
    apiRequest('/providers/notifications', {
      method: 'PUT',
      body: JSON.stringify({ consent })
    }),
  saveSettlementAccount: (data: { bank: string; cci: string; pin: string }) =>
    apiRequest('/providers/settlement-account', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  getProviderOrders: () => apiRequest('/providers/orders'),
  getSavingsEstimate: () => apiRequest('/providers/savings-estimate'),
  activateProvider: () => apiRequest('/providers/activate', { method: 'POST' }),
  getRecommendedProviders: () => apiRequest('/providers/recommended'),
  getAffiliatedProviders: () => apiRequest('/providers/affiliated'),
  getProviderByQr: (code: string) => apiRequest(`/providers/by-qr?code=${encodeURIComponent(code)}`),
  createPurchase: async (data: { provider_id: string; total_cents: number; installments?: number }) =>
    apiRequest('/credit/purchases', {
      method: 'POST',
      body: JSON.stringify({ ...data, ...(await buildIntegrityPayload('CREDIT_PURCHASE')) })
    }),

  // Scoring — Bloque 1
  getMyScore: () => apiRequest('/credit/score/me'),
  postScoringSignal: (type: string, ref_id?: string) =>
    apiRequest('/credit/scoring/signals', {
      method: 'POST',
      body: JSON.stringify({ type, ref_id })
    }),

  // Bloque 4: conformidad Openpay (sandbox)
  sandboxOpenpayPay: (purchaseId: string) =>
    apiRequest('/sandbox/openpay/pay', {
      method: 'POST',
      body: JSON.stringify({ purchase_id: purchaseId })
    })
};
