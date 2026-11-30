/**
 * Analytics centralizado con PostHog.
 * Reglas de privacidad fintech:
 *  - Nunca enviar: teléfono, DNI, nombre real, montos en texto libre, tokens de sesión.
 *  - distinct_id = merchant_id / provider_id (ya es un UUID opaco del servidor).
 *  - Los montos viajan como enteros en centavos (no string con coma).
 */
import posthog from 'posthog-js';
import { errorInfo, sanitizeProps, type AnalyticsEvent } from '../services/analyticsEvents.ts';

const PH_KEY = import.meta.env.VITE_POSTHOG_KEY as string | undefined;
const PH_HOST = (import.meta.env.VITE_POSTHOG_HOST as string | undefined) ?? 'https://us.i.posthog.com';

let initialized = false;

export function initAnalytics() {
  if (initialized || !PH_KEY) return;
  try {
    posthog.init(PH_KEY, {
      api_host: PH_HOST,
      capture_pageview: false,
      capture_pageleave: false,
      autocapture: false,
      session_recording: { maskAllInputs: true, maskTextSelector: '*' },
      persistence: 'memory',
      disable_session_recording: true,
    });
    initialized = true;
  } catch {
    /* analytics nunca debe romper la app */
  }
}

export function identifyUser(id: string, role: 'MERCHANT' | 'PROVIDER') {
  if (!initialized) return;
  try { posthog.identify(id, { role }); } catch { /* noop */ }
}

export function resetUser() {
  if (!initialized) return;
  try { posthog.reset(); } catch { /* noop */ }
}

export function trackScreen(screen: string, props?: Record<string, unknown>) {
  if (!initialized) return;
  try { posthog.capture('screen_view', { screen, ...props }); } catch { /* noop */ }
}

export function track(event: AnalyticsEvent, props?: Record<string, unknown>) {
  if (!initialized) return;
  try { posthog.capture(event, sanitizeProps(props)); } catch { /* noop */ }
}

/** Reporta un fallo sin mensaje ni stack (podrían traer datos personales): solo tipo, nombre y código. */
export function reportCrash(err: unknown, kind: 'render' | 'window' | 'promise') {
  track('app_error', errorInfo(err, kind));
}

let errorHandlersInstalled = false;

/** Captura errores no controlados de la ventana y promesas rechazadas. */
export function installErrorReporting() {
  if (errorHandlersInstalled || typeof window === 'undefined') return;
  errorHandlersInstalled = true;
  window.addEventListener('error', (e) => {
    if (e.error) reportCrash(e.error, 'window');
  });
  window.addEventListener('unhandledrejection', (e) => reportCrash(e.reason, 'promise'));
}
