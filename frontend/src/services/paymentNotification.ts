// Lectura de las notificaciones de Yape/Plin/bancos. Es lógica pura (sin Android ni red) para poder probarla.
//
// Reglas:
//  - Solo un abono RECIBIDO cuenta como venta. "Yapeaste S/ 10", "Enviaste…", "Pagaste…" son egresos del propio
//    comercio y no se registran (antes se confundían con ventas porque la notificación también dice "S/").
//  - Si el texto no deja claro que es un abono recibido, se ignora: es mejor no registrar que inventar una venta.
//  - El monto se lee en enteros (céntimos), sin decimales flotantes.

export type NotificationKind = 'INCOMING' | 'OUTGOING' | 'UNKNOWN';

export interface ParsedNotification {
  kind: NotificationKind;
  source: 'YAPE' | 'PLIN';
  amountCents: number;
  payerName: string | null;
  operationRef: string | null;
}

// "S/ 1,250.50", "S/1250", "S/ 50,5", "S/ 12.90"
const AMOUNT = /S\/\s*((?:\d{1,3}(?:[.,]\d{3})+|\d{1,7})(?:[.,]\d{1,2})?)(?!\d)/i;
const AMOUNT_SOLES = /(\d{1,7}(?:[.,]\d{1,2})?)\s*soles/i;

const INCOMING = [
  /\bte\s+(?:ha\s+)?(?:envi[oó]|enviaron|yape[oó]|yapearon|pline[oó]|plinearon|transfiri[oó]|transfirieron|abon[oó]|abonaron|pag[oó]|pagaron|deposit[oó]|depositaron)(?![A-Za-zÁÉÍÓÚÑáéíóúñ])/i,
  /\bte\s+han\s+(?:enviado|transferido|depositado|yapeado|abonado)(?![A-Za-zÁÉÍÓÚÑáéíóúñ])/i,
  /\brecibiste\b/i,
  /\bhas\s+recibido\b/i,
  /\babono\s+(?:recibido|en\s+tu\s+cuenta)\b/i,
  /\bpago\s+recibido\b/i
];
const OUTGOING = [
  /\byapeaste\b/i,
  /\benviaste\b/i,
  /\bpagaste\b/i,
  /\btransferiste\b/i,
  /\bplineaste\b/i,
  /\bcompra\b/i,
  /\bconsumo\b/i,
  /\bretiro\b/i,
  /\bcargo\b/i,
  /\bd[eé]bito\b/i,
  /\bpago\s+de\s+servicio\b/i,
  /\bpagaste\s+tu\b/i
];

/** Convierte "1,250.50", "1.250,50", "50,5" o "12.9" en céntimos enteros. Devuelve 0 si no es válido. */
export function amountToCents(raw: string): number {
  const s = raw.trim();
  if (!/^\d[\d.,]*$/.test(s)) return 0;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  const lastSep = Math.max(lastDot, lastComma);
  let intPart = s;
  let frac = '';
  if (lastSep >= 0) {
    const tail = s.slice(lastSep + 1);
    const sepCount = (s.match(/[.,]/g) ?? []).length;
    // Tres dígitos tras el único separador = miles ("1,250"); uno o dos = decimales.
    const isThousands = tail.length === 3 && sepCount === 1 && !(lastDot >= 0 && lastComma >= 0);
    const hasBoth = lastDot >= 0 && lastComma >= 0;
    if (hasBoth || tail.length <= 2 || (tail.length > 3)) {
      intPart = s.slice(0, lastSep);
      frac = tail;
    } else if (isThousands || sepCount > 1) {
      intPart = s;
      frac = '';
    }
  }
  const whole = intPart.replace(/[.,]/g, '');
  if (!/^\d+$/.test(whole) || (frac && !/^\d{1,2}$/.test(frac))) return 0;
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  return Number.isSafeInteger(cents) && cents > 0 && cents <= 100_000_000 ? cents : 0;
}

export function extractAmountCents(text: string): number {
  const m = AMOUNT.exec(text) ?? AMOUNT_SOLES.exec(text);
  return m ? amountToCents(m[1]) : 0;
}

function cleanName(raw: string | undefined): string | null {
  if (!raw) return null;
  const name = raw
    .replace(/[0-9*•_/\\|<>{}[\]()=+"“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return name.length >= 2 ? name : null;
}

function extractPayer(text: string): string | null {
  // "Juan Pérez te envió un pago por S/ 10"  /  "Juan P. te yapeó S/ 10"
  const before = /^\s*([A-Za-zÁÉÍÓÚÑáéíóúñ][A-Za-zÁÉÍÓÚÑáéíóúñ.' ]{1,50}?)\s+te\s+(?:ha\s+)?(?:envi|yape|plin|transfir|abon|pag|deposit)/i.exec(text);
  if (before) return cleanName(before[1]);
  // "Recibiste S/ 20.00 de Juan Pérez"
  const after = /\bde\s+([A-Za-zÁÉÍÓÚÑáéíóúñ][A-Za-zÁÉÍÓÚÑáéíóúñ.' ]{1,50})(?:\s*[.,]|\s+(?:a\s+tu|en\s+tu|el\s+|con\s+)|$)/i.exec(text);
  return after ? cleanName(after[1]) : null;
}

function extractOperation(text: string): string | null {
  const m = /(?:operaci[oó]n|c[oó]d(?:igo)?\.?(?:\s+de\s+operaci[oó]n)?|n[°º.]?\s*op(?:eraci[oó]n)?)\s*[:#]?\s*([A-Z0-9-]{5,24})/i.exec(text);
  return m ? m[1].toUpperCase() : null;
}

export function sourceOf(appPackage: string | null | undefined): 'YAPE' | 'PLIN' {
  return /yape/i.test(appPackage ?? '') ? 'YAPE' : 'PLIN';
}

export function parsePaymentNotification(input: { appPackage?: string | null; title?: string | null; text?: string | null }): ParsedNotification {
  const title = (input.title ?? '').trim();
  const text = (input.text ?? '').trim();
  const body = `${title} ${text}`.trim();
  const source = sourceOf(input.appPackage);
  const amountCents = extractAmountCents(body);
  const outgoing = OUTGOING.some((r) => r.test(body));
  const incoming = INCOMING.some((r) => r.test(body));
  // Una notificación que dice a la vez que recibió y que envió es ambigua: no se registra como venta.
  const kind: NotificationKind = outgoing ? 'OUTGOING' : incoming ? 'INCOMING' : 'UNKNOWN';
  return {
    kind,
    source,
    amountCents,
    payerName: kind === 'INCOMING' ? extractPayer(text || title) ?? extractPayer(title) : null,
    operationRef: kind === 'INCOMING' ? extractOperation(body) : null
  };
}

/** Hash corto y estable (FNV-1a de 53 bits). No es criptográfico: solo sirve para identificar el mismo aviso. */
export function noticeHash(s: string): string {
  let h1 = 0x811c9dc5 ^ 0;
  let h2 = 0xdeadbeef;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return h1.toString(36) + h2.toString(36);
}

/** Identificador estable del aviso: el mismo aviso repetido por Android produce el mismo id. */
export function noticeClientId(appPackage: string, postTime: number | null | undefined, title: string, text: string): string {
  return `ntf_${noticeHash(`${appPackage}|${title}|${text}`)}_${postTime && postTime > 0 ? postTime : 0}`;
}
