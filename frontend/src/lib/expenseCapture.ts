// Motor puro de captura rápida de gastos del negocio (Kuota · PEN en céntimos enteros).
// Sin dependencias externas ni floats para cálculo monetario.

export const EXPENSE_CATEGORIES = [
  { id: 'MERCADERIA', label: 'Mercadería', emoji: '📦', hint: 'Pan, bolsas, abarrotes, insumos' },
  { id: 'PROVEEDOR', label: 'Proveedor', emoji: '🚚', hint: 'Distribuidora, pedidos, flete' },
  { id: 'SERVICIOS', label: 'Servicios', emoji: '💡', hint: 'Luz, agua, internet, gas' },
  { id: 'PERSONAL', label: 'Personal', emoji: '👥', hint: 'Sueldo, jornal, ayudante' },
  { id: 'ALQUILER', label: 'Alquiler', emoji: '🏠', hint: 'Local, puesto, almacén' },
  { id: 'OTROS', label: 'Otros', emoji: '🧾', hint: 'Movilidad, papelería, varios' }
] as const;

export type ExpenseCategoryId = (typeof EXPENSE_CATEGORIES)[number]['id'];

export const EXPENSE_CHANNELS = [
  { id: 'CASH', label: 'Efectivo' },
  { id: 'YAPE', label: 'Yape' },
  { id: 'PLIN', label: 'Plin' },
  { id: 'BANK', label: 'Banco' }
] as const;

export type ExpenseChannelId = (typeof EXPENSE_CHANNELS)[number]['id'];

export const QUICK_EXPENSE_TAGS = [
  'Urgente',
  'Con boleta',
  'Mayorista',
  'Turno mañana',
  'Turno tarde',
  'Delivery'
] as const;

export const MAX_EXPENSE_TAGS = 5;
export const MAX_EXPENSE_TAG_LEN = 24;
export const MAX_EXPENSE_NOTE_LEN = 200;

/** Limpia, deduplica (sin distinguir mayúsculas) y limita etiquetas a máximo 5. */
export function sanitizeExpenseTags(raw: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const cleaned = item.trim().replace(/\s+/g, ' ').slice(0, MAX_EXPENSE_TAG_LEN);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_EXPENSE_TAGS) break;
  }
  return out;
}

/** Devuelve fecha YYYY-MM-DD en zona horaria de Lima (UTC-5). */
export function getLimaDateString(offsetDays = 0, nowMs: number = Date.now()): string {
  const limaMs = nowMs - 5 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000;
  const d = new Date(limaMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Etiqueta breve en español de Perú para fecha seleccionada ("Hoy", "Ayer", "28 dic"). */
export function formatExpenseDateLabel(
  dateStr: string | null | undefined,
  nowMs: number = Date.now()
): string {
  const today = getLimaDateString(0, nowMs);
  if (!dateStr || dateStr === today) return 'Hoy';
  if (dateStr === getLimaDateString(-1, nowMs)) return 'Ayer';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return 'Hoy';
  const [y, m, d] = dateStr.split('-').map(Number);
  try {
    return new Intl.DateTimeFormat('es-PE', {
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC'
    }).format(new Date(Date.UTC(y, m - 1, d, 12, 0, 0)));
  } catch {
    return dateStr;
  }
}

/** Configuración centralizada de moneda (Kuota solo PEN en esta versión). */
export const currencyConfig = {
  code: 'PEN' as const,
  symbol: 'S/',
  locale: 'es-PE',
  decimals: 2,
  decimalSeparator: '.',
  thousandsSeparator: ',',
  // S/ 9,999,999.99 equivale a 999,999,999 céntimos (7 dígitos enteros + 2 decimales = 9 dígitos totales).
  maxIntegerDigits: 7,
  maxAmountCents: 999_999_999,
  minAmountCents: 10,
  showDecimalKey: true
} as const;

export const MAX_AMOUNT_NOTICE = `Monto máximo: ${currencyConfig.symbol} 9,999,999.99`;
export const DIV_BY_ZERO_MESSAGE = 'No se puede dividir entre 0';
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const CATEGORY_PULSE_MAX_MS = 1500;
export const ORDER_RULE_THRESHOLD = 3;

export function getCategoryMeta(id: string | null | undefined) {
  if (!id) return null;
  const upper = id.toUpperCase();
  return EXPENSE_CATEGORIES.find((c) => c.id === upper) ?? null;
}

export function getChannelLabel(id: string | null | undefined): string {
  if (!id) return 'Efectivo';
  const upper = id.toUpperCase();
  return EXPENSE_CHANNELS.find((c) => c.id === upper)?.label ?? 'Efectivo';
}

/** Formatea céntimos enteros en es-PE ("S/ 1,250.50") sin usar división float. */
export function formatPenFromCents(cents: number, opts?: { withSymbol?: boolean }): string {
  const withSymbol = opts?.withSymbol ?? true;
  const safe = Number.isFinite(cents) ? Math.max(0, Math.round(cents)) : 0;
  const solesPart = Math.floor(safe / 100);
  const centsPart = safe % 100;
  const grouped = solesPart
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, currencyConfig.thousandsSeparator);
  const dec = String(centsPart).padStart(currencyConfig.decimals, '0');
  const numStr = `${grouped}${currencyConfig.decimalSeparator}${dec}`;
  return withSymbol ? `${currencyConfig.symbol} ${numStr}` : numStr;
}

/** Formatea una hora ISO en formato es-PE corto (ej. "09:40 a. m."). */
export function formatExpenseTime(iso?: string | null): string {
  if (!iso) return 'Ahora';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'Ahora';
  try {
    return new Intl.DateTimeFormat('es-PE', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }).format(new Date(ms));
  } catch {
    return 'Ahora';
  }
}

export type ExpressionOperator = '+' | '-' | '*' | '/';
export type KeypadKey =
  | '0'
  | '1'
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9'
  | '.'
  | ExpressionOperator
  | 'BACKSPACE'
  | 'CLEAR';

const OPERATOR_SYMBOLS: Record<ExpressionOperator, string> = {
  '+': '+',
  '-': '−',
  '*': '×',
  '/': '÷'
};

function isOperatorChar(ch: string): ch is ExpressionOperator {
  return ch === '+' || ch === '-' || ch === '*' || ch === '/';
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

/** Convierte un token numérico ("12.5", "8.", "0.10", "45") a céntimos BigInt exactos. */
function parseOperandToCentsBig(token: string): bigint | null {
  if (!/^\d+(?:\.\d{0,2})?$/.test(token)) return null;
  const [intPart, rawDec = ''] = token.split('.');
  const decPart = rawDec.padEnd(2, '0').slice(0, 2);
  return BigInt(intPart) * 100n + BigInt(decPart);
}

/** Agrupa miles con coma preservando el punto decimal y decimales tal como se escriben. */
export function formatTokenForDisplay(token: string): string {
  if (!token) return '';
  const hasDot = token.includes('.');
  const [rawInt, rawDec = ''] = token.split('.');
  const normalizedInt = rawInt.replace(/^0+(?=\d)/, '') || '0';
  const grouped = normalizedInt.replace(/\B(?=(\d{3})+(?!\d))/g, currencyConfig.thousandsSeparator);
  return hasDot ? `${grouped}${currencyConfig.decimalSeparator}${rawDec}` : grouped;
}

export interface ExpressionEvalResult {
  status: 'empty' | 'ok' | 'div_by_zero' | 'negative' | 'overflow' | 'invalid';
  cents: number | null;
  hasOperator: boolean;
  trailingOperator: ExpressionOperator | null;
  formattedExpression: string;
  formattedResult: string;
  errorMessage: string | null;
}

function tokenizeExpression(raw: string): {
  operands: string[];
  operators: ExpressionOperator[];
  trailingOperator: ExpressionOperator | null;
  valid: boolean;
} {
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned) {
    return { operands: [], operators: [], trailingOperator: null, valid: true };
  }
  const operands: string[] = [];
  const operators: ExpressionOperator[] = [];
  let current = '';

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      current += ch;
    } else if (isOperatorChar(ch)) {
      if (!current) {
        return { operands: [], operators: [], trailingOperator: null, valid: false };
      }
      operands.push(current);
      current = '';
      operators.push(ch);
    } else {
      return { operands: [], operators: [], trailingOperator: null, valid: false };
    }
  }

  let trailingOperator: ExpressionOperator | null = null;
  if (current) {
    operands.push(current);
  } else if (operators.length > 0) {
    trailingOperator = operators.pop() ?? null;
  }

  return { operands, operators, trailingOperator, valid: operands.length > 0 };
}

/**
 * Evalúa una expresión aritmética de izquierda a derecha (sin precedencia)
 * usando aritmética racional exacta en BigInt y redondea a céntimos una sola vez al final.
 */
export function evaluateExpenseExpression(rawExpr: string): ExpressionEvalResult {
  const cleaned = rawExpr.replace(/\s+/g, '');
  if (!cleaned) {
    return {
      status: 'empty',
      cents: null,
      hasOperator: false,
      trailingOperator: null,
      formattedExpression: '',
      formattedResult: '',
      errorMessage: null
    };
  }

  const parsed = tokenizeExpression(cleaned);
  if (!parsed.valid || parsed.operands.length === 0) {
    return {
      status: 'invalid',
      cents: null,
      hasOperator: false,
      trailingOperator: null,
      formattedExpression: cleaned,
      formattedResult: '',
      errorMessage: 'Expresión no válida'
    };
  }

  const parts: string[] = [];
  for (let i = 0; i < parsed.operands.length; i++) {
    parts.push(formatTokenForDisplay(parsed.operands[i]));
    if (i < parsed.operators.length) {
      parts.push(OPERATOR_SYMBOLS[parsed.operators[i]]);
    }
  }
  if (parsed.trailingOperator) {
    parts.push(OPERATOR_SYMBOLS[parsed.trailingOperator]);
  }
  const formattedExpression = parts.join(' ');
  const hasOperator = parsed.operators.length > 0 || parsed.trailingOperator !== null;

  const firstCents = parseOperandToCentsBig(parsed.operands[0]);
  if (firstCents === null) {
    return {
      status: 'invalid',
      cents: null,
      hasOperator,
      trailingOperator: parsed.trailingOperator,
      formattedExpression,
      formattedResult: '',
      errorMessage: 'Expresión no válida'
    };
  }

  // Valor acumulado expresado como fracción exacta de céntimos: accNum / accDen
  let accNum = firstCents;
  let accDen = 1n;

  for (let i = 0; i < parsed.operators.length; i++) {
    const op = parsed.operators[i];
    const nextCents = parseOperandToCentsBig(parsed.operands[i + 1]);
    if (nextCents === null) {
      return {
        status: 'invalid',
        cents: null,
        hasOperator,
        trailingOperator: parsed.trailingOperator,
        formattedExpression,
        formattedResult: '',
        errorMessage: 'Expresión no válida'
      };
    }

    if (op === '+') {
      accNum = accNum + nextCents * accDen;
    } else if (op === '-') {
      accNum = accNum - nextCents * accDen;
    } else if (op === '*') {
      // Operando derecho es factor real (nextCents / 100)
      accNum = accNum * nextCents;
      accDen = accDen * 100n;
    } else if (op === '/') {
      if (nextCents === 0n) {
        return {
          status: 'div_by_zero',
          cents: null,
          hasOperator: true,
          trailingOperator: parsed.trailingOperator,
          formattedExpression,
          formattedResult: '',
          errorMessage: DIV_BY_ZERO_MESSAGE
        };
      }
      accNum = accNum * 100n;
      accDen = accDen * nextCents;
    }

    const g = gcdBigInt(accNum, accDen);
    accNum /= g;
    accDen /= g;
  }

  if (accNum < 0n) {
    return {
      status: 'negative',
      cents: null,
      hasOperator,
      trailingOperator: parsed.trailingOperator,
      formattedExpression,
      formattedResult: '',
      errorMessage: 'El gasto debe ser un monto positivo'
    };
  }

  // Redondeo único al final (half-up) a céntimos enteros
  const roundedBig = (accNum * 2n + accDen) / (2n * accDen);
  if (roundedBig > BigInt(currencyConfig.maxAmountCents)) {
    return {
      status: 'overflow',
      cents: null,
      hasOperator,
      trailingOperator: parsed.trailingOperator,
      formattedExpression,
      formattedResult: '',
      errorMessage: MAX_AMOUNT_NOTICE
    };
  }

  const cents = Number(roundedBig);
  return {
    status: 'ok',
    cents,
    hasOperator,
    trailingOperator: parsed.trailingOperator,
    formattedExpression,
    formattedResult: formatPenFromCents(cents, { withSymbol: false }),
    errorMessage: null
  };
}

/** Aplica una tecla del pad numérico a la expresión actual respetando todas las reglas de PEN. */
export function applyKeypadKey(
  expr: string,
  key: KeypadKey
): { nextExpr: string; notice: string | null; rejected: boolean } {
  if (key === 'CLEAR') {
    return { nextExpr: '', notice: null, rejected: false };
  }

  if (key === 'BACKSPACE') {
    return { nextExpr: expr.slice(0, -1), notice: null, rejected: false };
  }

  if (isOperatorChar(key)) {
    if (!expr) {
      return { nextExpr: expr, notice: null, rejected: true };
    }
    const last = expr[expr.length - 1];
    if (isOperatorChar(last)) {
      return { nextExpr: expr.slice(0, -1) + key, notice: null, rejected: false };
    }
    if (last === '.') {
      return { nextExpr: `${expr}00${key}`, notice: null, rejected: false };
    }
    return { nextExpr: expr + key, notice: null, rejected: false };
  }

  // Segmento del operando activo (después del último operador)
  let lastOpIdx = -1;
  for (let i = expr.length - 1; i >= 0; i--) {
    if (isOperatorChar(expr[i])) {
      lastOpIdx = i;
      break;
    }
  }
  const prefix = expr.slice(0, lastOpIdx + 1);
  const current = expr.slice(lastOpIdx + 1);

  if (key === '.') {
    if (current.includes('.')) {
      return { nextExpr: expr, notice: null, rejected: true };
    }
    const nextSegment = current === '' ? '0.' : `${current}.`;
    return { nextExpr: prefix + nextSegment, notice: null, rejected: false };
  }

  // Dígito 0-9
  if (current.includes('.')) {
    const [, dec = ''] = current.split('.');
    if (dec.length >= currencyConfig.decimals) {
      return { nextExpr: expr, notice: null, rejected: true };
    }
    const candidate = expr + key;
    const evalRes = evaluateExpenseExpression(candidate);
    if (evalRes.status === 'overflow') {
      return { nextExpr: expr, notice: MAX_AMOUNT_NOTICE, rejected: true };
    }
    return { nextExpr: candidate, notice: null, rejected: false };
  }

  // Parte entera
  if (current === '0') {
    const nextSegment = key === '0' ? '0' : key;
    return { nextExpr: prefix + nextSegment, notice: null, rejected: false };
  }

  if (current.length >= currencyConfig.maxIntegerDigits) {
    return { nextExpr: expr, notice: MAX_AMOUNT_NOTICE, rejected: true };
  }

  const candidate = expr + key;
  const evalRes = evaluateExpenseExpression(candidate);
  if (evalRes.status === 'overflow') {
    return { nextExpr: expr, notice: MAX_AMOUNT_NOTICE, rejected: true };
  }
  return { nextExpr: candidate, notice: null, rejected: false };
}

/**
 * Entrada mixta (§6.3): solo cuando la descripción contiene únicamente dígitos
 * (sin letras, sin espacios, sin signos) se considera número pendiente.
 */
export function getPendingNumberFromDescription(
  description: string
): { raw: string; cents: number } | null {
  if (!/^\d+$/.test(description)) return null;
  const trimmedZeros = description.replace(/^0+(?=\d)/, '');
  if (trimmedZeros.length > currencyConfig.maxIntegerDigits) return null;
  const soles = Number(trimmedZeros);
  if (!Number.isSafeInteger(soles) || soles <= 0) {
    return trimmedZeros === '0' ? { raw: '0', cents: 0 } : null;
  }
  const cents = soles * 100;
  if (cents > currencyConfig.maxAmountCents) return null;
  return { raw: trimmedZeros, cents };
}

export type PastedDescriptionResult =
  | { kind: 'amount'; expr: string; cents: number; overLimit: boolean }
  | { kind: 'text'; text: string };

/**
 * Parsea texto pegado en la descripción (§6.3):
 * - "S/ 12.50", "S/ 12,50", "12,50", "12.5", "S/ 1,250.50" -> monto (y limpia descripción).
 * - Cualquier letra adicional ("3 cafés con leche") o negativo -> texto normal.
 * - Solo dígitos sin formato ("3") -> texto normal (entra en flujo de número pendiente).
 */
export function parsePastedDescription(raw: string): PastedDescriptionResult {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'text', text: '' };

  const hasSolPrefix = /^s\/\s*/i.test(trimmed);
  const body = trimmed.replace(/^s\/\s*/i, '').trim();

  // Si queda cualquier letra o signo negativo, es texto descriptivo
  if (!body || /[a-zA-ZáéíóúñÁÉÍÓÚÑüÜ-]/.test(body)) {
    return { kind: 'text', text: raw };
  }

  // Solo dígitos sin "S/" ni separador decimal -> sigue la regla de número pendiente
  if (!hasSolPrefix && /^\d+$/.test(body)) {
    return { kind: 'text', text: body };
  }

  let intPart = '';
  let decPart = '';

  if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(body)) {
    // es-PE agrupado con coma de miles y punto decimal (ej. 1,250.50 o 1,250)
    const [i, d = ''] = body.split('.');
    intPart = i.replace(/,/g, '');
    decPart = d;
  } else if (/^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(body)) {
    // Formato alternativo con punto de miles y coma decimal (ej. 1.250,50)
    const [i, d = ''] = body.split(',');
    intPart = i.replace(/\./g, '');
    decPart = d;
  } else if (/^\d+[.,]\d{1,2}$/.test(body)) {
    // Decimal simple con punto o coma (ej. 12.50, 12,50, 12.5)
    const [i, d = ''] = body.split(/[.,]/);
    intPart = i;
    decPart = d;
  } else if (hasSolPrefix && /^\d+$/.test(body)) {
    // "S/ 15" o "S/ 120"
    intPart = body;
    decPart = '';
  } else {
    return { kind: 'text', text: raw };
  }

  const normalizedInt = intPart.replace(/^0+(?=\d)/, '') || '0';
  const paddedDec = decPart.padEnd(2, '0').slice(0, 2);
  const centsBig = BigInt(normalizedInt) * 100n + BigInt(paddedDec);

  if (centsBig > BigInt(currencyConfig.maxAmountCents)) {
    return {
      kind: 'amount',
      expr: decPart ? `${normalizedInt}.${decPart}` : normalizedInt,
      cents: currencyConfig.maxAmountCents + 1,
      overLimit: true
    };
  }

  const expr = decPart ? `${normalizedInt}.${decPart}` : normalizedInt;
  return {
    kind: 'amount',
    expr,
    cents: Number(centsBig),
    overLimit: false
  };
}

// ── Resolución local de categoría (< 300 ms, sin red, español de Perú) ────────

const CATEGORY_KEYWORDS: Record<ExpenseCategoryId, readonly string[]> = {
  MERCADERIA: [
    'mercaderia',
    'pan',
    'panadero',
    'panaderia',
    'cafe',
    'bolsa',
    'caja',
    'empaque',
    'envase',
    'insumo',
    'harina',
    'azucar',
    'leche',
    'arroz',
    'aceite',
    'pollo',
    'carne',
    'verdura',
    'fruta',
    'gaseosa',
    'bebida',
    'galleta',
    'abarrote',
    'tela',
    'hilo',
    'boton',
    'cierre',
    'stock',
    'inventario',
    'producto',
    'ingrediente',
    'hielo',
    'servilleta',
    'vaso',
    'taper',
    'descartable',
    'snack',
    'chocolate',
    'cerveza',
    'licor',
    'bodega',
    'mercado',
    'mayorista',
    'empanada',
    'jugo',
    'huevo',
    'queso',
    'jamon'
  ],
  PROVEEDOR: [
    'proveedor',
    'distribuidor',
    'distribuidora',
    'factura',
    'pedido',
    'flete',
    'despacho',
    'reparto',
    'fabricante',
    'importador',
    'alicorp',
    'gloria',
    'backus',
    'lindley',
    'coca cola',
    'inca kola',
    'san fernando',
    'molitalia',
    'nestle',
    'abastecimiento',
    'consignacion'
  ],
  SERVICIOS: [
    'luz',
    'agua',
    'internet',
    'recibo',
    'enel',
    'luz del sur',
    'sedapal',
    'movistar',
    'claro',
    'entel',
    'bitel',
    'win',
    'wifi',
    'telefono',
    'celular',
    'recarga',
    'gas',
    'calidda',
    'balon',
    'mantenimiento',
    'reparacion',
    'limpieza',
    'fumigacion',
    'seguridad',
    'alarma',
    'hosting',
    'sistema',
    'software',
    'niubiz',
    'izipay',
    'sunat',
    'contador',
    'contabilidad',
    'impuesto',
    'arbitrio'
  ],
  PERSONAL: [
    'sueldo',
    'jornal',
    'ayudante',
    'personal',
    'planilla',
    'cajero',
    'cajera',
    'mozo',
    'mesero',
    'cocinero',
    'cocinera',
    'vendedor',
    'vendedora',
    'adelanto',
    'bono',
    'gratificacion',
    'cts',
    'essalud',
    'afp',
    'propina',
    'viatico',
    'chofer',
    'motorizado',
    'repartidor',
    'trabajador',
    'empleado'
  ],
  ALQUILER: [
    'alquiler',
    'local',
    'tienda',
    'puesto',
    'stand',
    'galeria',
    'almacen',
    'deposito',
    'cochera',
    'estacionamiento',
    'renta',
    'arrendamiento'
  ],
  OTROS: [
    'taxi',
    'uber',
    'indrive',
    'pasaje',
    'movilidad',
    'combustible',
    'gasolina',
    'peaje',
    'papeleria',
    'lapicero',
    'cuaderno',
    'tinta',
    'impresion',
    'copia',
    'publicidad',
    'volante',
    'anuncio',
    'regalo',
    'donacion',
    'multa',
    'tramite'
  ]
};

/** Normaliza texto: minúsculas, sin tildes, sin signos de puntuación. */
export function normalizeExpenseText(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenVariants(word: string): string[] {
  const out = [word];
  if (word.length > 3 && word.endsWith('s')) {
    out.push(word.slice(0, -1));
  }
  if (word.length > 4 && word.endsWith('es')) {
    out.push(word.slice(0, -2));
  }
  return out;
}

export type LearnedCategoryMap = Record<string, Partial<Record<ExpenseCategoryId, number>>>;

function pickLearnedCategory(
  learned: LearnedCategoryMap | undefined,
  normalized: string,
  tokens: string[]
): ExpenseCategoryId | null {
  if (!learned) return null;

  const checkKey = (key: string): ExpenseCategoryId | null => {
    const counts = learned[key];
    if (!counts) return null;
    let bestCat: ExpenseCategoryId | null = null;
    let bestCount = 0;
    let tie = false;
    for (const [cat, cnt] of Object.entries(counts) as Array<[ExpenseCategoryId, number]>) {
      if (cnt < 3) continue;
      if (cnt > bestCount) {
        bestCount = cnt;
        bestCat = cat;
        tie = false;
      } else if (cnt === bestCount) {
        tie = true;
      }
    }
    return tie ? null : bestCat;
  };

  const direct = checkKey(normalized);
  if (direct) return direct;

  let found: ExpenseCategoryId | null = null;
  for (const tok of tokens) {
    if (tok.length < 3) continue;
    for (const variant of tokenVariants(tok)) {
      const hit = checkKey(variant);
      if (hit) {
        if (found && found !== hit) return null; // empate entre términos aprendidos
        found = hit;
        break;
      }
    }
  }
  return found;
}

/**
 * Sugiere la categoría en el cliente sin llamadas de red.
 * Prioridad: aprendizaje local (3+ guardados) -> historial cargado -> tabla es-PE.
 * Si hay empate o ninguna coincidencia devuelve null ("Sin categoría").
 */
export function suggestCategoryLocal(
  description: string,
  opts?: {
    learned?: LearnedCategoryMap;
    history?: ReadonlyArray<{ description: string; category: string }>;
  }
): ExpenseCategoryId | null {
  const normalized = normalizeExpenseText(description);
  if (normalized.length < 2) return null;

  // Solo números no sugieren categoría
  if (/^\d+$/.test(normalized)) return null;

  const tokens = normalized.split(' ').filter(Boolean);

  // 1. Aprendizaje del negocio en este dispositivo (3 veces mismo término)
  const learnedHit = pickLearnedCategory(opts?.learned, normalized, tokens);
  if (learnedHit) return learnedHit;

  // 2. Historial de gastos ya cargado del negocio
  if (opts?.history && opts.history.length > 0) {
    const counts = new Map<ExpenseCategoryId, number>();
    for (const item of opts.history) {
      const meta = getCategoryMeta(item.category);
      if (!meta) continue;
      if (normalizeExpenseText(item.description) === normalized) {
        counts.set(meta.id, (counts.get(meta.id) ?? 0) + 1);
      }
    }
    if (counts.size > 0) {
      let best: ExpenseCategoryId | null = null;
      let bestScore = 0;
      let tie = false;
      for (const [cat, score] of counts.entries()) {
        if (score > bestScore) {
          bestScore = score;
          best = cat;
          tie = false;
        } else if (score === bestScore) {
          tie = true;
        }
      }
      if (!tie && best) return best;
    }
  }

  // 3. Tabla de palabras clave en español de Perú
  const tokenVariantSet = new Set<string>();
  for (const tok of tokens) {
    for (const v of tokenVariants(tok)) {
      tokenVariantSet.add(v);
    }
  }

  const scores = new Map<ExpenseCategoryId, number>();
  for (const cat of EXPENSE_CATEGORIES) {
    let score = 0;
    for (const kw of CATEGORY_KEYWORDS[cat.id]) {
      if (kw.includes(' ')) {
        if (normalized.includes(kw)) score += 2;
      } else if (tokenVariantSet.has(kw)) {
        score += 1;
      }
    }
    if (score > 0) scores.set(cat.id, score);
  }

  if (scores.size === 0) return null;

  let winner: ExpenseCategoryId | null = null;
  let maxScore = 0;
  let tie = false;
  for (const [cat, score] of scores.entries()) {
    if (score > maxScore) {
      maxScore = score;
      winner = cat;
      tie = false;
    } else if (score === maxScore) {
      tie = true;
    }
  }

  return tie ? null : winner;
}

// ── Persistencia local por usuario (localStorage) ────────────────────────────

function scopeKey(merchantId: string | null | undefined): string {
  const clean = (merchantId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return clean || 'default';
}

function draftStorageKey(merchantId: string | null | undefined): string {
  return `kuota.expense.draft.${scopeKey(merchantId)}`;
}

function orderStorageKey(merchantId: string | null | undefined): string {
  return `kuota.expense.order.${scopeKey(merchantId)}`;
}

function learnStorageKey(merchantId: string | null | undefined): string {
  return `kuota.expense.cat_learn.${scopeKey(merchantId)}`;
}

function safeReadStorage(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeWriteStorage(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* almacenamiento restringido */
  }
}

export interface ExpenseDraft {
  description: string;
  amountExpr: string;
  category: ExpenseCategoryId | null;
  categoryManual: boolean;
  channel: ExpenseChannelId;
  tags: string[];
  note: string;
  expenseDate: string | null;
  activeField: 'description' | 'amount';
  savedAt: number;
}

export function hasDraftContent(draft: Pick<ExpenseDraft, 'description' | 'amountExpr'>): boolean {
  return draft.description.trim().length > 0 || draft.amountExpr.trim().length > 0;
}

export function loadExpenseDraft(
  merchantId: string | null | undefined,
  nowMs: number = Date.now()
): ExpenseDraft | null {
  const raw = safeReadStorage(draftStorageKey(merchantId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ExpenseDraft>;
    if (typeof parsed.savedAt !== 'number' || nowMs - parsed.savedAt > DRAFT_TTL_MS) {
      safeWriteStorage(draftStorageKey(merchantId), null);
      return null;
    }
    const description = typeof parsed.description === 'string' ? parsed.description : '';
    const amountExpr = typeof parsed.amountExpr === 'string' ? parsed.amountExpr : '';
    if (!hasDraftContent({ description, amountExpr })) {
      safeWriteStorage(draftStorageKey(merchantId), null);
      return null;
    }
    const category = getCategoryMeta(parsed.category)?.id ?? null;
    const channel: ExpenseChannelId = EXPENSE_CHANNELS.some((c) => c.id === parsed.channel)
      ? (parsed.channel as ExpenseChannelId)
      : 'CASH';
    const tags = Array.isArray(parsed.tags)
      ? sanitizeExpenseTags(parsed.tags.filter((t): t is string => typeof t === 'string'))
      : [];
    const note = typeof parsed.note === 'string' ? parsed.note.slice(0, MAX_EXPENSE_NOTE_LEN) : '';
    const expenseDate =
      typeof parsed.expenseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.expenseDate)
        ? parsed.expenseDate
        : null;
    return {
      description,
      amountExpr,
      category,
      categoryManual: Boolean(parsed.categoryManual),
      channel,
      tags,
      note,
      expenseDate,
      activeField: parsed.activeField === 'amount' ? 'amount' : 'description',
      savedAt: parsed.savedAt
    };
  } catch {
    safeWriteStorage(draftStorageKey(merchantId), null);
    return null;
  }
}

export function saveExpenseDraft(
  merchantId: string | null | undefined,
  draft: Omit<ExpenseDraft, 'savedAt' | 'tags' | 'note' | 'expenseDate'> &
    Partial<Pick<ExpenseDraft, 'tags' | 'note' | 'expenseDate'>>,
  nowMs: number = Date.now()
): { saved: boolean; replacedPrevious: boolean } {
  if (!hasDraftContent(draft)) {
    return { saved: false, replacedPrevious: false };
  }
  const previous = loadExpenseDraft(merchantId, nowMs);
  const payload: ExpenseDraft = {
    description: draft.description,
    amountExpr: draft.amountExpr,
    category: draft.category,
    categoryManual: draft.categoryManual,
    channel: draft.channel,
    tags: sanitizeExpenseTags(draft.tags ?? []),
    note: (draft.note ?? '').slice(0, MAX_EXPENSE_NOTE_LEN),
    expenseDate:
      typeof draft.expenseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(draft.expenseDate)
        ? draft.expenseDate
        : null,
    activeField: draft.activeField,
    savedAt: nowMs
  };
  safeWriteStorage(draftStorageKey(merchantId), JSON.stringify(payload));
  return { saved: true, replacedPrevious: previous !== null };
}

export function clearExpenseDraft(merchantId: string | null | undefined): void {
  safeWriteStorage(draftStorageKey(merchantId), null);
}

export interface ExpenseOrderPref {
  amountFirstCount: number;
  prompted: boolean;
  order: 'description_first' | 'amount_first';
}

const DEFAULT_ORDER_PREF: ExpenseOrderPref = {
  amountFirstCount: 0,
  prompted: false,
  order: 'description_first'
};

export function loadExpenseOrderPref(merchantId: string | null | undefined): ExpenseOrderPref {
  const raw = safeReadStorage(orderStorageKey(merchantId));
  if (!raw) return { ...DEFAULT_ORDER_PREF };
  try {
    const parsed = JSON.parse(raw) as Partial<ExpenseOrderPref>;
    return {
      amountFirstCount:
        typeof parsed.amountFirstCount === 'number' && Number.isFinite(parsed.amountFirstCount)
          ? Math.max(0, Math.trunc(parsed.amountFirstCount))
          : 0,
      prompted: Boolean(parsed.prompted),
      order: parsed.order === 'amount_first' ? 'amount_first' : 'description_first'
    };
  } catch {
    return { ...DEFAULT_ORDER_PREF };
  }
}

function saveExpenseOrderPref(merchantId: string | null | undefined, pref: ExpenseOrderPref): void {
  safeWriteStorage(orderStorageKey(merchantId), JSON.stringify(pref));
}

/**
 * Registra un gasto guardado que comenzó por el monto (descripción vacía en ese instante).
 * Al llegar a 3 (y solo una vez si nunca respondió) indica mostrar la pregunta de orden.
 */
export function recordAmountFirstSave(merchantId: string | null | undefined): {
  pref: ExpenseOrderPref;
  shouldShowQuestion: boolean;
} {
  const current = loadExpenseOrderPref(merchantId);
  if (current.prompted || current.order === 'amount_first') {
    return { pref: current, shouldShowQuestion: false };
  }
  const nextCount = Math.min(ORDER_RULE_THRESHOLD, current.amountFirstCount + 1);
  const next: ExpenseOrderPref = {
    ...current,
    amountFirstCount: nextCount
  };
  saveExpenseOrderPref(merchantId, next);
  return {
    pref: next,
    shouldShowQuestion: nextCount >= ORDER_RULE_THRESHOLD && !next.prompted
  };
}

/** Guarda la respuesta única (sí/no) del usuario a la regla de las tres veces. */
export function answerOrderQuestion(
  merchantId: string | null | undefined,
  preferAmountFirst: boolean
): ExpenseOrderPref {
  const current = loadExpenseOrderPref(merchantId);
  const next: ExpenseOrderPref = {
    amountFirstCount: Math.max(ORDER_RULE_THRESHOLD, current.amountFirstCount),
    prompted: true,
    order: preferAmountFirst ? 'amount_first' : 'description_first'
  };
  saveExpenseOrderPref(merchantId, next);
  return next;
}

export function loadCategoryLearning(merchantId: string | null | undefined): LearnedCategoryMap {
  const raw = safeReadStorage(learnStorageKey(merchantId));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as LearnedCategoryMap)
      : {};
  } catch {
    return {};
  }
}

/** Registra una asociación término -> categoría para aprendizaje local (activa a partir de 3 guardados). */
export function recordCategoryLearning(
  merchantId: string | null | undefined,
  description: string,
  category: ExpenseCategoryId
): LearnedCategoryMap {
  const normalized = normalizeExpenseText(description);
  if (normalized.length < 2) return loadCategoryLearning(merchantId);
  const map = loadCategoryLearning(merchantId);

  const bump = (term: string) => {
    if (!term || term.length < 2 || /^\d+$/.test(term)) return;
    const entry = map[term] ?? {};
    entry[category] = (entry[category] ?? 0) + 1;
    map[term] = entry;
  };

  bump(normalized);
  const tokens = normalized.split(' ').filter((t) => t.length >= 3 && !/^\d+$/.test(t));
  if (tokens.length === 1) {
    for (const v of tokenVariants(tokens[0])) {
      if (v !== normalized) bump(v);
    }
  }

  // Acotar tamaño en localStorage (máximo 150 términos recientes)
  const keys = Object.keys(map);
  if (keys.length > 150) {
    for (const oldKey of keys.slice(0, keys.length - 150)) {
      delete map[oldKey];
    }
  }

  safeWriteStorage(learnStorageKey(merchantId), JSON.stringify(map));
  return map;
}
