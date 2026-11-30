// Plan de eventos de analítica: lista cerrada de nombres, saneo de propiedades y forma de los reportes de fallo.
// Embudos que se miden con estos eventos (detalle en docs/analitica.md):
//   Registro:        onboarding_step_done (step: identity → activity → products → pin)
//   Primer cobro:    payment_link_created
//   Primera venta:   sale_recorded (manual) o listener_sales_captured (avisos del celular)
//   Primera compra:  buy_qr_scan_opened → buy_qr_scan_success → buy_purchase_confirmed
//   Fallos:          app_error

export const ANALYTICS_EVENTS = [
  'screen_view',
  'onboarding_step_done',
  'sale_recorded',
  'listener_sales_captured',
  'payment_link_created',
  'installment_simulated',
  'kuotear_sell_tapped',
  'kuotear_buy_tapped',
  'buy_search_sheet_opened',
  'buy_qr_scan_opened',
  'buy_qr_scan_success',
  'buy_qr_scan_failed',
  'buy_purchase_confirmed',
  'app_error'
] as const;
export type AnalyticsEvent = (typeof ANALYTICS_EVENTS)[number];

// Claves que nunca viajan, aunque alguien las agregue por error (datos personales y secretos).
const FORBIDDEN_KEY = /(phone|tel[eé]fono|celular|dni|ruc|name|nombre|pin|token|email|correo|address|direcci[oó]n|password|clave|secret)/i;
const LOOKS_LIKE_ID_NUMBER = /\d{6,}/;

export type SafeProps = Record<string, string | number | boolean>;

/** Deja solo valores simples y seguros: sin claves personales, sin números largos en texto, montos en céntimos enteros. */
export function sanitizeProps(props?: Record<string, unknown>): SafeProps {
  const out: SafeProps = {};
  if (!props) return out;
  for (const [key, value] of Object.entries(props)) {
    if (FORBIDDEN_KEY.test(key)) continue;
    if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      if (/_cents$/.test(key) && !Number.isInteger(value)) continue;
      out[key] = value;
    } else if (typeof value === 'string') {
      if (value.length > 64 || LOOKS_LIKE_ID_NUMBER.test(value)) continue;
      out[key] = value;
    }
  }
  return out;
}

/** Datos mínimos de un fallo: tipo, nombre del error y, si lo tiene, estado HTTP y código. Nunca el mensaje ni la pila (pueden traer datos personales). */
export function errorInfo(err: unknown, kind: 'render' | 'window' | 'promise'): SafeProps {
  const info: SafeProps = { kind, error_name: 'Error' };
  if (err && typeof err === 'object') {
    const e = err as { name?: unknown; status?: unknown; code?: unknown };
    if (typeof e.name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(e.name)) info.error_name = e.name;
    if (typeof e.status === 'number' && Number.isInteger(e.status)) info.status = e.status;
    if (typeof e.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.code)) info.code = e.code;
  }
  return info;
}
