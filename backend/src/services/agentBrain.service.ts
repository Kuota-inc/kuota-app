// Cerebro IA generativa v5.6 + Personalización Automática por Comercio + Memoria Conversacional +
// Búsqueda Semántica + Motor de Horarios (America/Lima) + Escudo Personales vs. Clientes
// para el Agente de Ventas por WhatsApp de Kuota (Meta WhatsApp Cloud API).
// Soporta Google Gemini (GEMINI_API_KEY o llave propia del comercio), OpenAI-compatible (OPENAI_API_KEY)
// y motor inteligente local (SMART_LOCAL v5.6) con búsqueda semántica, cotizador, variantes y seguimiento de pedidos.
import { decryptSecret } from '../security/crypto.js';
import {
  callGeminiWithPool,
  hasPlatformGeminiKey,
  isLikelyGeminiApiKey,
  normalizeActiveGeminiModel,
  resolveGeminiKeyPool
} from '../integrations/geminiPool.js';
import { formatSoles } from '../security/time.js';
import type { WhatsAppReplyButton } from '../integrations/messaging.js';
import { computeSemanticEmbedding, cosineSimilarityJs, normalizeSpanishText } from './semanticSearch.service.js';

export interface BusinessHoursConfig {
  tz: string;
  days: number[]; // 0 = Domingo, 1 = Lunes ... 6 = Sábado
  start: string; // "08:00"
  end: string; // "20:00"
}

export interface BusinessHoursEval {
  enabled: boolean;
  isOpen: boolean;
  mode: 'AUTO_REPLY' | 'AWAY_MESSAGE' | 'SILENT';
  currentLimaDay: number;
  currentLimaTime: string;
  awayMessage: string;
}

export interface ContactPolicyEval {
  allow: boolean;
  contactType: 'CUSTOMER' | 'PERSONAL';
  reason:
    | 'ALLOWED'
    | 'EXISTING_CUSTOMER'
    | 'COMMERCIAL_INTENT'
    | 'EXCLUDED_LIST'
    | 'NOT_IN_ALLOWLIST'
    | 'PERSONAL_CHAT_FILTERED';
}

export interface AgentCatalogItem {
  product_id: string;
  name: string;
  price_cents: number;
  compare_at_price_cents?: number | null;
  available_stock: number | null;
  category?: string | null;
  description?: string | null;
  photos?: string[];
  variants?: Array<{ name: string; options: string[] }>;
  collections?: string[];
  tags?: string[];
  sku?: string | null;
}

export interface AgentStoreContext {
  title?: string | null;
  tagline?: string | null;
  announcement_bar?: string | null;
  announcement_enabled?: boolean;
  return_policy_text?: string | null;
  return_window_days?: number | null;
}

export interface AgentDeliveryOption {
  type: string;
  label?: string;
  zones?: string[];
  fee_cents: number;
  eta_text?: string | null;
}

export interface AgentCustomerOrderSummary {
  id: string;
  status: string;
  total_cents: number;
  items_summary: string;
  pay360_code?: string | null;
  delivery_code?: string | null;
  boleta_number?: string | null;
  created_at: string;
}

export interface AgentCustomerContext {
  isReturning: boolean;
  pastOrdersCount: number;
  recentOrders: AgentCustomerOrderSummary[];
}

export interface AgentBrainInput {
  cfg: Record<string, any>;
  merchant: Record<string, any>;
  customerName: string;
  text: string;
  buttonReplyId?: string;
  catalog: AgentCatalogItem[];
  storeUrl: string | null;
  storeContext?: AgentStoreContext | null;
  deliverySummary: string | null;
  deliveryMethods?: AgentDeliveryOption[];
  customerContext?: AgentCustomerContext | null;
  history: Array<{ sender: string; body: string }>;
  isAfterHoursNote?: boolean;
  forceDeterministic?: boolean;
}

export interface AgentBrainDecision {
  engine: 'GEMINI' | 'OPENAI' | 'SMART_LOCAL';
  intent:
    | 'GREETING'
    | 'CATALOG'
    | 'PRODUCT_INFO'
    | 'ORDER'
    | 'ORDER_STATUS'
    | 'QUOTE'
    | 'OFFERS'
    | 'FAQ'
    | 'HANDOFF'
    | 'PERSONAL'
    | 'OTHER';
  reply: string | null;
  productId: string | null;
  qty: number;
  selectedVariant?: string | null;
  shouldCreateOrder: boolean;
  shouldSendPhoto: boolean;
  isPersonal: boolean;
  buttons: WhatsAppReplyButton[];
}

export const WHATSAPP_AI_DISCLOSURE_RE =
  /\b(inteligencia artificial|asistente de ia|agente de ia|soy una ia)\b/i;

/**
 * Garantiza por cumplimiento normativo (Ley N.° 31814 / Transparencia IA)
 * que Rocki / el Agente de WhatsApp SIEMPRE informe explícitamente en el primer mensaje
 * de cada conversación que el usuario está hablando con una Inteligencia Artificial (IA).
 */
export function ensureWhatsAppFirstMessageAiDisclosure(
  reply: string,
  isFirstAgentTurn: boolean,
  agentName?: string | null,
  storeName?: string | null
): string {
  const trimmed = reply.trim();
  if (!isFirstAgentTurn || !trimmed) return trimmed;
  if (WHATSAPP_AI_DISCLOSURE_RE.test(trimmed)) return trimmed;
  const rawName = (agentName || '').trim();
  const displayName = !rawName || /^(el\s+)?asistente$/i.test(rawName) ? 'Rocki' : rawName;
  const shop = (storeName || '').trim();
  const notice = `🤖 Soy *${displayName}*, una *Inteligencia Artificial (IA)*${shop ? ` que asiste a *${shop}*` : ' de Kuota'}.`;
  return `${notice}\n${trimmed}`;
}

const DEFAULT_HOURS: BusinessHoursConfig = {
  tz: 'America/Lima',
  days: [1, 2, 3, 4, 5, 6],
  start: '08:00',
  end: '20:00'
};

const stripAccents = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

const cleanPhone9 = (v: unknown) => String(v ?? '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');

export function parsePhoneList(raw: unknown): string[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) arr = parsed;
      else arr = raw.split(/[\n,;]+/);
    } catch {
      arr = raw.split(/[\n,;]+/);
    }
  }
  const out = new Set<string>();
  for (const item of arr) {
    const p = cleanPhone9(item);
    if (p.length === 9 && p.startsWith('9')) out.add(p);
  }
  return Array.from(out).slice(0, 200);
}

export function parseKeywordList(raw: unknown): string[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      arr = Array.isArray(parsed) ? parsed : raw.split(/[\n,;]+/);
    } catch {
      arr = raw.split(/[\n,;]+/);
    }
  }
  return Array.from(
    new Set(
      arr
        .map((x) => String(x ?? '').trim().slice(0, 40))
        .filter((x) => x.length >= 2)
    )
  ).slice(0, 40);
}

export function parseBusinessHours(raw: unknown): BusinessHoursConfig {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, any>;
    return normalizeHours(o);
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return normalizeHours(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_HOURS };
    }
  }
  return { ...DEFAULT_HOURS };
}

function normalizeHours(o: Record<string, any>): BusinessHoursConfig {
  const days = Array.isArray(o.days)
    ? Array.from(new Set(o.days.map((d: any) => Number(d)).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6))).sort()
    : [...DEFAULT_HOURS.days];
  const validTime = (t: unknown, fb: string) => (typeof t === 'string' && /^\d{2}:\d{2}$/.test(t.trim()) ? t.trim() : fb);
  return {
    tz: typeof o.tz === 'string' && o.tz.trim() ? o.tz.trim() : 'America/Lima',
    days: days.length ? days : [...DEFAULT_HOURS.days],
    start: validTime(o.start, DEFAULT_HOURS.start),
    end: validTime(o.end, DEFAULT_HOURS.end)
  };
}

const WEEKDAY_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Evalúa si el comercio está dentro de su horario de atención en hora oficial de Lima (UTC-5). */
export function evaluateBusinessHours(cfg: Record<string, any>, now = new Date()): BusinessHoursEval {
  const enabled = Boolean(cfg?.business_hours_enabled);
  const modeRaw = String(cfg?.after_hours_mode || 'AWAY_MESSAGE').toUpperCase();
  const mode = (['AUTO_REPLY', 'AWAY_MESSAGE', 'SILENT'].includes(modeRaw) ? modeRaw : 'AWAY_MESSAGE') as
    | 'AUTO_REPLY'
    | 'AWAY_MESSAGE'
    | 'SILENT';
  const hours = parseBusinessHours(cfg?.business_hours_json);

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: hours.tz || 'America/Lima',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);

  const weekdayStr = parts.find((p) => p.type === 'weekday')?.value || 'Mon';
  const hh = parts.find((p) => p.type === 'hour')?.value || '12';
  const mm = parts.find((p) => p.type === 'minute')?.value || '00';
  const currentDay = WEEKDAY_MAP[weekdayStr] ?? 1;
  const normalizedHour = hh === '24' ? '00' : hh;
  const currentTime = `${normalizedHour}:${mm}`;

  let isOpen = true;
  if (enabled) {
    const dayMatches = hours.days.includes(currentDay);
    if (!dayMatches) {
      isOpen = false;
    } else if (hours.start <= hours.end) {
      isOpen = currentTime >= hours.start && currentTime <= hours.end;
    } else {
      // Turno nocturno que cruza medianoche (ej. 18:00 a 02:00)
      isOpen = currentTime >= hours.start || currentTime <= hours.end;
    }
  }

  const defaultAway = `Gracias por escribirnos. En este momento estamos fuera de nuestro horario de atención (${cfg?.schedule_text || `${hours.start} a ${hours.end}`}). Déjanos tu consulta o compra directo en nuestra tienda online y te atendemos a primera hora.`;
  const awayMessage =
    typeof cfg?.after_hours_message === 'string' && cfg.after_hours_message.trim()
      ? cfg.after_hours_message.trim()
      : defaultAway;

  return {
    enabled,
    isOpen,
    mode,
    currentLimaDay: currentDay,
    currentLimaTime: currentTime,
    awayMessage
  };
}

const PERSONAL_CHAT_RE =
  /\b(mama|papa|amor|mi vida|bebe|bb|almuerzo|almorzamos|cena|cenamos|ya llegue|donde estas|llamame|causa|bro|hermano|hermana|prima|primo|tio|tia|abuel[oa]|llaves|desayuno|jajaj+|jijij+|xd+)\b/i;

const SHORT_NON_COMMERCIAL_RE = /^(ok+|okay|ya+|si+|no+|dale|listo|gracias|vale|bien|chevere|genial|aja|mm+|jaja+|👍+|🙏+|😂+|❤️+)$/i;

const COMMERCIAL_INTENT_RE =
  /\b(precio|precios|cuanto|cuesta|valen?|catalogo|productos?|stock|disponib|talla|tallas|color|colores|modelo|modelos|delivery|envio|envios|yape|plin|pagar|pago|tarjeta|pedir|pedido|comprar|compra|quiero|dame|llevo|tienda|horario|ubicacion|direccion|boleta|factura|cotiz|info|informacion|promo|promocion|oferta|descuento|mayor|mayorista|negocio|venden|vendes|tienes|tienen|hacen|cuotas|asesor|cambio|cambios|devolucion|garantia|estado|seguimiento|rastreo|enviaron|llego|despacho|barato|economico|combo|pack)\b/i;

/** Escudo Personales vs. Clientes: protege chats familiares/personales en WhatsApp. */
export function evaluateContactPolicy(params: {
  cfg: Record<string, any>;
  customerPhone9: string;
  text: string;
  buttonReplyId?: string;
  hasActiveConv: boolean;
  existingContactType?: string | null;
  catalog: AgentCatalogItem[];
}): ContactPolicyEval {
  const { cfg, customerPhone9, text, buttonReplyId, hasActiveConv, existingContactType, catalog } = params;
  const modeRaw = String(cfg?.contact_filter_mode || 'ALL_EXCEPT_EXCLUDED').toUpperCase();
  const mode = ['COMMERCIAL_ONLY', 'ALL_EXCEPT_EXCLUDED', 'ALLOWLIST_ONLY'].includes(modeRaw)
    ? modeRaw
    : 'ALL_EXCEPT_EXCLUDED';

  const excluded = parsePhoneList(cfg?.excluded_phones_json);
  if (excluded.includes(customerPhone9)) {
    return { allow: false, contactType: 'PERSONAL', reason: 'EXCLUDED_LIST' };
  }

  if (mode === 'ALLOWLIST_ONLY') {
    const allowed = parsePhoneList(cfg?.allowed_phones_json);
    if (!allowed.includes(customerPhone9)) {
      return { allow: false, contactType: 'PERSONAL', reason: 'NOT_IN_ALLOWLIST' };
    }
    return { allow: true, contactType: 'CUSTOMER', reason: 'ALLOWED' };
  }

  if (mode === 'ALL_EXCEPT_EXCLUDED') {
    return { allow: true, contactType: 'CUSTOMER', reason: 'ALLOWED' };
  }

  // Modo COMMERCIAL_ONLY: ideal para celulares donde conviven chats personales y clientes
  if (buttonReplyId || /^[1-3]$/.test(text.trim())) {
    return { allow: true, contactType: 'CUSTOMER', reason: 'COMMERCIAL_INTENT' };
  }
  if (hasActiveConv && existingContactType !== 'PERSONAL') {
    return { allow: true, contactType: 'CUSTOMER', reason: 'EXISTING_CUSTOMER' };
  }

  const norm = stripAccents(text.trim());
  const customKeywords = parseKeywordList(cfg?.commercial_keywords_json).map(stripAccents);
  const matchesKeyword = customKeywords.some((kw) => norm.includes(kw));
  const matchesProduct = catalog.some((p) => {
    const tokens = stripAccents([p.name, p.category || '', ...(p.tags || [])].join(' '))
      .split(/\s+/)
      .filter((t) => t.length >= 3);
    return tokens.some((t) => norm.includes(t));
  });

  if (matchesKeyword || matchesProduct || COMMERCIAL_INTENT_RE.test(norm)) {
    return { allow: true, contactType: 'CUSTOMER', reason: 'COMMERCIAL_INTENT' };
  }

  if (PERSONAL_CHAT_RE.test(norm) || SHORT_NON_COMMERCIAL_RE.test(norm)) {
    return { allow: false, contactType: 'PERSONAL', reason: 'PERSONAL_CHAT_FILTERED' };
  }

  if (/^(buen[oa]s\s+(dias|tardes|noches)|saludos)\b/i.test(norm) && norm.length >= 12) {
    return { allow: true, contactType: 'CUSTOMER', reason: 'COMMERCIAL_INTENT' };
  }

  return { allow: false, contactType: 'PERSONAL', reason: 'PERSONAL_CHAT_FILTERED' };
}

/**
 * Extrae cantidad solicitada en lenguaje natural sin confundir tallas ("talla 38"),
 * precios ("S/ 50", "80 soles"), horas ("5 pm", "10:00") ni códigos de pedido.
 */
export function extractQuantity(text: string): number {
  let cleaned = stripAccents(text);
  // Eliminar códigos de pedido, precios, horas, tallas numéricas y referencias
  cleaned = cleaned
    .replace(/\bord_[a-z0-9_-]+\b/gi, ' ')
    .replace(/(?:s\/\.?|soles?|pen)\s*\d+(?:[.,]\d+)?/gi, ' ')
    .replace(/\d+(?:[.,]\d+)?\s*(?:soles?|pen|s\/\.?|%|horas?|hrs?|hs|am|pm|dias?|semanas?|minutos?|min)\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ')
    .replace(/\b(?:talla|talle|numero|nro\.?|n°|num\.?|medida|calzado|zapato|zapatilla)\s*\d{1,2}\b/gi, ' ')
    .replace(/\b(?:menos\s+de|hasta|maximo|bajo|desde|entre|presupuesto(?:\s+de)?)\s*\d+(?:[.,]\d+)?/gi, ' ');

  if (/\bmedia\s+docena\b/i.test(cleaned)) return 6;
  if (/\b(?:una\s+)?docena\b/i.test(cleaned)) return 12;
  if (/\bun\s+par\b/i.test(cleaned) && !/\bpar\s+de\s+zapat/i.test(cleaned)) return 2;

  // 1) Patrón explícito con multiplicador o unidad ("x3", "2 uds", "3 polos", "quiero 4")
  const explicitMatch =
    /\b(?:x\s*(\d{1,2})|(\d{1,2})\s*(?:unid(?:ades?)?|uds?\.?|u\b|pzas?|piezas?|polos?|casacas?|chompas?|pares?|cajas?|bolsas?|packs?|combos?|botellas?|platos?|porciones?|paquetes?|juegos?|kits?)|(?:quiero|dame|llevo|pedir|pido|mandame|enviame|separa(?:me)?|reserva(?:me)?|necesito|cotiza(?:me)?|salen|cuestan)\s+(?:x\s*)?(\d{1,2}))\b/i.exec(
      cleaned
    );
  if (explicitMatch) {
    const rawNum = explicitMatch[1] || explicitMatch[2] || explicitMatch[3];
    const n = Number(rawNum);
    if (Number.isInteger(n) && n >= 1 && n <= 20) return n;
  }

  // 2) Número aislado razonable al inicio o sin contexto de precio/talla (1..20)
  const looseMatch = /(?:^|\s)(\d{1,2})(?=\s+[a-z]{3,}|\s*$)/i.exec(cleaned);
  if (looseMatch) {
    const n = Number(looseMatch[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 20) return n;
  }

  const words: Record<string, number> = {
    dos: 2,
    tres: 3,
    cuatro: 4,
    cinco: 5,
    seis: 6,
    siete: 7,
    ocho: 8,
    nueve: 9,
    diez: 10
  };
  for (const [w, n] of Object.entries(words)) {
    if (new RegExp(`\\b${w}\\b`, 'i').test(cleaned)) return n;
  }
  return 1;
}

/** Personalización automática según el rubro del comercio, su tienda, promociones y tono. */
interface MerchantPersona {
  industryLabel: string;
  expertiseHint: string;
  greetingTag: string;
  storeName: string;
  announcement: string | null;
  tagline: string | null;
}

function buildMerchantPersona(
  merchant: Record<string, any>,
  cfg: Record<string, any>,
  storeContext?: AgentStoreContext | null
): MerchantPersona {
  const cat = String(merchant.category || 'OTHER').toUpperCase();
  const storeName = String(storeContext?.title || merchant.business_name || 'nuestra tienda').trim();
  const announcement =
    storeContext?.announcement_enabled !== false && storeContext?.announcement_bar?.trim()
      ? storeContext.announcement_bar.trim()
      : null;
  const tagline = storeContext?.tagline?.trim() || null;

  const map: Record<string, { industryLabel: string; expertiseHint: string; greetingTag: string }> = {
    TEXTILES: {
      industryLabel: 'Moda, ropa y confección peruana',
      expertiseHint: 'Asesora sobre tallas, colores, telas, combinaciones y stock real; sugiere alternativas de la misma prenda si una talla/modelo se agotó.',
      greetingTag: 'moda y prendas'
    },
    FOOTWEAR: {
      industryLabel: 'Calzado y accesorios',
      expertiseHint: 'Pregunta y confirma talla/color disponible antes de cerrar el pedido cuando el producto tenga variantes.',
      greetingTag: 'calzado y modelos'
    },
    GASTRONOMY: {
      industryLabel: 'Restaurante, cafetería o gastronomía',
      expertiseHint: 'Resalta frescura, porciones, tiempos de entrega y combos rápidos; facilita pedidos múltiples sin fricción.',
      greetingTag: 'carta y pedidos'
    },
    FOOD: {
      industryLabel: 'Bodega, minimarket y abarrotes',
      expertiseHint: 'Sé ágil confirmando disponibilidad, cantidades y envío rápido a la zona.',
      greetingTag: 'productos del día'
    },
    TECH: {
      industryLabel: 'Tecnología, accesorios y electrónica',
      expertiseHint: 'Destaca especificaciones clave de la descripción, compatibilidad, garantía y emisión de boleta.',
      greetingTag: 'tecnología y accesorios'
    }
  };
  const info = map[cat] ?? {
    industryLabel: String(merchant.category || 'Comercio minorista en Perú'),
    expertiseHint: 'Acompaña al cliente de forma consultiva: resuelve dudas de precio, envío, variantes y stock real, y cierra la venta con claridad.',
    greetingTag: 'catálogo'
  };

  return {
    ...info,
    storeName: storeName || String(cfg.agent_name || 'nuestro negocio'),
    announcement,
    tagline
  };
}

/** Extrae variante solicitada por el cliente si coincide con las variantes reales del producto. */
function detectSelectedVariant(text: string, product?: AgentCatalogItem): string | null {
  if (!product?.variants?.length) return null;
  const norm = stripAccents(text);
  const picks: string[] = [];
  for (const v of product.variants) {
    for (const opt of v.options || []) {
      const optNorm = stripAccents(opt.trim());
      if (!optNorm) continue;
      // Para tallas cortas (S, M, L, XL) exigir palabra completa o prefijo "talla"
      const re =
        optNorm.length <= 2
          ? new RegExp(`(?:\\btalla\\s+${optNorm}\\b|\\ben\\s+${optNorm}\\b|\\b${optNorm}\\b)`, 'i')
          : new RegExp(`\\b${optNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      if (re.test(norm)) {
        picks.push(`${v.name}: ${opt}`);
        break;
      }
    }
  }
  return picks.length > 0 ? picks.join(' · ') : null;
}

function formatProductVariants(p: AgentCatalogItem): string {
  if (!p.variants?.length) return '';
  return p.variants.map((v) => `${v.name}: ${v.options.join(', ')}`).join(' | ');
}

function formatOfferTag(p: AgentCatalogItem): string {
  if (p.compare_at_price_cents && p.compare_at_price_cents > p.price_cents) {
    const pct = Math.round(((p.compare_at_price_cents - p.price_cents) / p.compare_at_price_cents) * 100);
    return ` (antes ${formatSoles(p.compare_at_price_cents)}, -${pct}%)`;
  }
  return '';
}

/**
 * Búsqueda híbrida inteligente (Exacta + SKU + Tokens/Tags/Variantes + Semántica Vectorial)
 * con memoria conversacional sobre los últimos turnos del chat.
 */
function findBestProduct(
  text: string,
  catalog: AgentCatalogItem[],
  buttonReplyId?: string,
  history: Array<{ sender: string; body: string }> = []
): { item: AgentCatalogItem; fromHistory: boolean; score: number } | undefined {
  if (!catalog.length) return undefined;
  if (buttonReplyId?.startsWith('ORDER:')) {
    const id = buttonReplyId.slice(6);
    const found = catalog.find((p) => p.product_id === id);
    if (found) return { item: found, fromHistory: false, score: 100 };
  }

  const scoreAgainst = (
    query: string,
    allowMetaOnlyMatch = true
  ): { item: AgentCatalogItem; score: number; nameHit: boolean } | undefined => {
    const norm = stripAccents(query);
    if (!norm.trim()) return undefined;
    const qVec = computeSemanticEmbedding(query).vector;
    const GENERIC_ATTR_WORDS = new Set([
      'talla', 'tallas', 'color', 'colores', 'negro', 'negra', 'blanco', 'blanca', 'azul', 'rojo', 'roja', 'verde',
      'beige', 'gris', 'modelo', 'modelos', 'quiero', 'entonces', 'ahora', 'mismo', 'favor', 'unidades', 'unidad',
      'envio', 'delivery', 'precio', 'stock', 'disponible', 'tienes', 'tienen', 'cuanto', 'sale', 'salen'
    ]);
    const normWords = normalizeSpanishText(query)
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !GENERIC_ATTR_WORDS.has(w));

    let best: { item: AgentCatalogItem; score: number; nameHit: boolean } | undefined;
    for (const p of catalog) {
      const pNameNorm = stripAccents(p.name);
      if (pNameNorm.length >= 3 && norm.includes(pNameNorm)) {
        return { item: p, score: 50 + pNameNorm.length, nameHit: true };
      }
      if (p.sku && stripAccents(p.sku).length >= 3 && norm.includes(stripAccents(p.sku))) {
        return { item: p, score: 48, nameHit: true };
      }

      let nameScore = 0;
      const nameTokens = pNameNorm
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !GENERIC_ATTR_WORDS.has(t))
        .map((t) => t.replace(/s$/, ''));
      for (const t of nameTokens) {
        if (t.length >= 3 && norm.includes(t)) nameScore += t.length * 2.4;
      }

      let metaScore = 0;
      if (allowMetaOnlyMatch || nameScore > 0) {
        const metaBag = stripAccents(
          [p.category || '', ...(p.tags || []), ...(p.collections || []), p.description || ''].join(' ')
        );
        for (const w of normWords) {
          const stem = w.replace(/s$/, '');
          if (stem.length >= 3 && metaBag.includes(stem)) metaScore += 3.2;
        }
        // Similitud semántica vectorial solo si hay palabras con contenido real (no solo "talla M negro")
        if (normWords.length > 0) {
          const pCorpus = [p.name, p.category || '', p.description || '', ...(p.tags || []), ...(p.collections || [])].join(' ');
          const sim = cosineSimilarityJs(qVec, computeSemanticEmbedding(pCorpus).vector);
          if (sim >= 0.36) {
            metaScore += sim * 18;
          }
        }
      }

      const score = nameScore + metaScore;
      if (score >= 5.5 && (!best || score > best.score)) {
        best = { item: p, score, nameHit: nameScore > 0 };
      }
    }
    return best;
  };

  // Revisar memoria reciente (últimos 4 turnos) para continuidad de producto
  let historyHit: { item: AgentCatalogItem; score: number } | undefined;
  if (history.length > 0) {
    for (const h of history.slice(-6).reverse()) {
      const hit = scoreAgainst(h.body, false);
      if (hit) {
        historyHit = { item: hit.item, score: hit.score };
        break;
      }
    }
  }

  const direct = scoreAgainst(text, true);
  if (direct && (direct.nameHit || !historyHit)) {
    return { item: direct.item, fromHistory: false, score: direct.score };
  }

  // Continuidad conversacional: si el cliente responde con talla/cantidad/confirmación sin nombrar otro producto, conservar el producto en discusión
  const refersToContext =
    /\b(eso|ese|esa|este|esta|lo quiero|la quiero|damel[oa]|llev[oa]|si|confirm|pedir|quiero|cuanto sale|cuanto salen|talla|tallas|color|colores|foto|fotos|stock|hay|tienes|disponib|con envio|delivery|entonces|x\s*\d|\d)\b/i.test(
      stripAccents(text)
    );
  if (historyHit && refersToContext) {
    return { item: historyHit.item, fromHistory: true, score: historyHit.score };
  }
  if (direct) {
    return { item: direct.item, fromHistory: false, score: direct.score };
  }
  return undefined;
}

function resolveAiProvider(cfg: Record<string, any>): {
  provider: 'GEMINI' | 'OPENAI' | 'SMART_LOCAL';
  apiKey: string | null;
  model: string;
  baseUrl?: string;
  fallback?: { provider: 'GEMINI' | 'OPENAI'; apiKey: string; model: string; baseUrl?: string } | null;
} {
  if (cfg?.ai_enabled === false) {
    return { provider: 'SMART_LOCAL', apiKey: null, model: 'smart-local-v5.6' };
  }
  const pref = String(cfg?.ai_provider || 'AUTO').toUpperCase();
  const customKey = cfg?.ai_api_key_enc ? decryptSecret(String(cfg.ai_api_key_enc)) : null;
  const geminiKeys = resolveGeminiKeyPool(pref === 'GEMINI' || isLikelyGeminiApiKey(customKey) ? customKey : null);
  const geminiKey = geminiKeys[0] || null;
  const openaiKey =
    (pref === 'OPENAI' && customKey) ||
    (customKey?.startsWith('sk-') ? customKey : null) ||
    (process.env.OPENAI_API_KEY || '').trim() ||
    null;

  const geminiModel = normalizeActiveGeminiModel(
    (typeof cfg?.ai_model === 'string' && cfg.ai_model.trim()) || process.env.GEMINI_MODEL
  );
  const openaiModel = (typeof cfg?.ai_model === 'string' && cfg.ai_model.trim()) || process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const openaiBase = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');

  if (pref === 'SMART_LOCAL' || pref === 'DETERMINISTIC') {
    return { provider: 'SMART_LOCAL', apiKey: null, model: 'smart-local-v5.6' };
  }
  if ((pref === 'GEMINI' || pref === 'AUTO') && geminiKey) {
    return {
      provider: 'GEMINI',
      apiKey: geminiKey,
      model: geminiModel,
      fallback: pref === 'AUTO' && openaiKey ? { provider: 'OPENAI', apiKey: openaiKey, model: openaiModel, baseUrl: openaiBase } : null
    };
  }
  if ((pref === 'OPENAI' || pref === 'AUTO') && openaiKey) {
    return {
      provider: 'OPENAI',
      apiKey: openaiKey,
      model: openaiModel,
      baseUrl: openaiBase,
      fallback: pref === 'AUTO' && geminiKey ? { provider: 'GEMINI', apiKey: geminiKey, model: geminiModel } : null
    };
  }
  return { provider: 'SMART_LOCAL', apiKey: null, model: 'smart-local-v5.6' };
}

function orderStatusLabelEs(status: string): string {
  switch (String(status || '').toUpperCase()) {
    case 'PENDING':
    case 'PENDING_PAYMENT':
      return 'Pendiente de pago';
    case 'PAID':
      return 'Pagado · esperando confirmación del comercio';
    case 'ACCEPTED':
      return 'Confirmado y en preparación';
    case 'SHIPPED':
      return 'En camino / listo para entrega';
    case 'DELIVERED':
    case 'FULFILLED':
      return 'Entregado';
    case 'CANCELLED':
      return 'Cancelado';
    case 'REJECTED':
      return 'Rechazado';
    case 'REFUNDED':
      return 'Reembolsado';
    default:
      return status || 'Registrado';
  }
}

function buildSystemPrompt(input: AgentBrainInput): string {
  const { cfg, merchant, catalog, storeUrl, storeContext, deliverySummary, deliveryMethods, customerContext, isAfterHoursNote } = input;
  const isFormal = merchant.ruc_verified === true;
  const persona = buildMerchantPersona(merchant, cfg, storeContext);

  const toneGuide =
    cfg.tone === 'PROFESIONAL'
      ? 'Trato formal, ejecutivo y cordial (usa "estimado/a", redacción impecable, sin jerga).'
      : cfg.tone === 'DIRECTO'
        ? 'Respuestas ultra ágiles, directas y claras (máximo 2-3 líneas con datos concretos).'
        : 'Trato cálido, consultivo y natural de comercio peruano moderno (amable, resolutivo, sin sonar robótico ni repetitivo).';

  const catalogLines =
    catalog.length > 0
      ? catalog
          .slice(0, 45)
          .map((p) => {
            const parts = [
              `id="${p.product_id}"`,
              p.name,
              `${formatSoles(p.price_cents)}${formatOfferTag(p)}`,
              `stock=${p.available_stock === null ? 'ilimitado' : p.available_stock}`
            ];
            if (p.category) parts.push(`cat=${p.category}`);
            const varStr = formatProductVariants(p);
            if (varStr) parts.push(`variantes=[${varStr}]`);
            if (p.collections?.length) parts.push(`colecciones=${p.collections.join(',')}`);
            if (p.tags?.length) parts.push(`tags=${p.tags.slice(0, 5).join(',')}`);
            if (p.description) parts.push(`desc="${p.description.slice(0, 110)}"`);
            return `- ${parts.join(' | ')}`;
          })
          .join('\n')
      : '(El comercio aún no cargó productos en su catálogo)';

  const deliveryLines = deliveryMethods?.length
    ? deliveryMethods
        .map((d) => {
          const name = d.label || (d.type === 'PICKUP' ? 'Recojo en tienda' : d.type === 'LOCAL' ? 'Delivery local' : 'Envío a provincia');
          const fee = Number(d.fee_cents) > 0 ? formatSoles(Number(d.fee_cents)) : 'gratis';
          const zones = d.zones?.length ? ` · zonas: ${d.zones.join(', ')}` : '';
          return `${name}: ${fee}${d.eta_text ? ` (${d.eta_text})` : ''}${zones}`;
        })
        .join(' | ')
    : deliverySummary;

  const paymentsDesc =
    isFormal && cfg.accept_kuota_payments
      ? 'Yape, Plin, bancos (360 Pay) y tarjetas — con boleta electrónica automática SUNAT'
      : `QR de Yape o Plin (${cfg.yape_qr_label || persona.storeName})`;

  const customerLines = customerContext
    ? [
        customerContext.isReturning
          ? `Cliente recurrente (${customerContext.pastOrdersCount} pedidos registrados). Trátalo con cercanía y continuidad.`
          : 'Primer contacto o sin pedidos previos registrados.',
        ...customerContext.recentOrders.slice(0, 3).map((o) => {
          const extra = [
            o.pay360_code ? `código_360pay=${o.pay360_code}` : null,
            o.delivery_code ? `código_entrega=${o.delivery_code}` : null,
            o.boleta_number ? `boleta=${o.boleta_number}` : null
          ]
            .filter(Boolean)
            .join(', ');
          return `  * Pedido ${o.id}: ${o.items_summary} · ${formatSoles(o.total_cents)} · estado="${orderStatusLabelEs(o.status)}"${extra ? ` (${extra})` : ''}`;
        })
      ].join('\n')
    : '';

  const isFirstAgentTurn = !input.history.some((h) => h.sender === 'AGENT');
  return [
    `Eres ${cfg.agent_name || 'Rocki'}, asistente comercial de Inteligencia Artificial (IA) de "${persona.storeName}" en Perú, atendiendo por WhatsApp.`,
    isFirstAgentTurn
      ? `REGLA OBLIGATORIA DE PRIMER MENSAJE (Ley N.° 31814): Este es tu PRIMER mensaje al cliente; avisa explícitamente al inicio que eres ${cfg.agent_name || 'Rocki'}, una Inteligencia Artificial (IA) de "${persona.storeName}".`
      : '',
    `PERFIL AUTOMÁTICO DEL COMERCIO:`,
    `- Rubro: ${persona.industryLabel}. ${persona.expertiseHint}`,
    persona.tagline ? `- Propuesta de valor: ${persona.tagline}` : '',
    persona.announcement ? `- Promoción / anuncio vigente: ${persona.announcement}` : '',
    `- Estilo conversacional: ${toneGuide}`,
    `- Horario: ${cfg.schedule_text || 'Lun a Sáb · 8:00 a 20:00'}${isAfterHoursNote ? ' (NOTA: ahora mismo están fuera de horario; aclara amablemente que el despacho o atención humana retoma al abrir).' : ''}`,
    `- Medios de pago: ${paymentsDesc}.`,
    deliveryLines ? `- Entregas y zonas: ${deliveryLines}.` : '',
    merchant.address || merchant.district ? `- Ubicación: ${[merchant.address, merchant.district].filter(Boolean).join(', ')}.` : '',
    storeContext?.return_policy_text
      ? `- Cambios y devoluciones (${storeContext.return_window_days || 7} días): ${storeContext.return_policy_text.slice(0, 260)}`
      : '',
    storeUrl ? `- Tienda online oficial: ${storeUrl}` : '',
    cfg.business_instructions ? `INSTRUCCIONES PERSONALIZADAS DEL DUEÑO:\n${String(cfg.business_instructions).slice(0, 1400)}` : '',
    customerLines ? `MEMORIA DEL CLIENTE ACTUAL (${input.customerName}):\n${customerLines}` : '',
    `CATÁLOGO EN VIVO (ÚNICA FUENTE DE VERDAD — STOCK Y PRECIOS REALES):\n${catalogLines}`,
    `MANUAL DE VENTAS INTERACTIVO (NIVEL COMERCIO PREMIUM):`,
    `1. NUNCA inventes productos, precios, variantes, descuentos ni códigos de pago.`,
    `2. Usa la memoria del historial: si el cliente dice "quiero 2", "en talla M", "cuánto sale con envío" o "dámelo", continúa sobre el producto que venían conversando sin pedirle que repita todo.`,
    `3. Si preguntan por ofertas/descuentos, muestra primero productos con precio anterior tachado o el anuncio vigente de la tienda.`,
    `4. Si preguntan cuánto sale una cantidad + envío, calcula la suma exacta en soles usando el precio del catálogo y la tarifa de entrega real.`,
    `5. Si un producto tiene stock=0 o piden más unidades que el stock disponible, informa el stock exacto y recomienda 1-2 alternativas disponibles similares.`,
    `6. Si el cliente pregunta por el estado de su pedido, boleta o código de entrega, responde con los datos reales de MEMORIA DEL CLIENTE ACTUAL (intent="ORDER_STATUS").`,
    `7. Si el cliente confirma que desea comprar/pedir un producto con stock suficiente, marca should_create_order=true, product_id exacto, qty (1-20) y selected_variant si eligió talla/color/opción. NO inventes códigos 360 Pay porque Kuota los genera.`,
    `8. Si pide hablar con una persona/dueño/asesor o reporta un problema/reclamo, marca intent="HANDOFF".`,
    `9. Si es charla puramente personal/familiar ajena al comercio, marca is_personal=true e intent="PERSONAL".`,
    `10. Responde SIEMPRE en JSON válido con esta forma exacta (máximo 3 botones interactivos cortos <=20 chars):`,
    `{"intent":"GREETING|CATALOG|PRODUCT_INFO|ORDER|ORDER_STATUS|QUOTE|OFFERS|FAQ|HANDOFF|PERSONAL|OTHER","reply":"respuesta natural y útil para WhatsApp (<650 chars, formato negritas con *texto*)","product_id":null,"qty":1,"selected_variant":null,"should_create_order":false,"should_send_photo":false,"is_personal":false,"buttons":[{"id":"CATALOG","title":"Ver catálogo"}]}`
  ]
    .filter(Boolean)
    .join('\n');
}

async function callSingleProvider(
  resolved: { provider: 'GEMINI' | 'OPENAI'; apiKey: string; model: string; baseUrl?: string },
  input: AgentBrainInput
): Promise<AgentBrainDecision | null> {
  const systemPrompt = buildSystemPrompt(input);
  const recentHistory = input.history.slice(-12);

  try {
    let rawText = '';
    if (resolved.provider === 'GEMINI') {
      const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
      for (const h of recentHistory) {
        const role: 'user' | 'model' = h.sender === 'CUSTOMER' ? 'user' : 'model';
        const body = h.body.slice(0, 360);
        if (contents.length > 0 && contents[contents.length - 1].role === role) {
          contents[contents.length - 1].parts[0].text += `\n${body}`;
        } else {
          contents.push({ role, parts: [{ text: body }] });
        }
      }
      const currentMsg = `[Cliente: ${input.customerName}] ${input.text}`;
      if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
        contents[contents.length - 1].parts[0].text += `\n${currentMsg}`;
      } else {
        contents.push({ role: 'user', parts: [{ text: currentMsg }] });
      }

      const customKey = input.cfg?.ai_api_key_enc ? decryptSecret(String(input.cfg.ai_api_key_enc)) : null;
      const gemRes = await callGeminiWithPool({
        systemInstructionText: systemPrompt,
        contents,
        preferredModel: resolved.model,
        temperature: 0.3,
        maxOutputTokens: 700,
        thinkingBudget: 128,
        timeoutMs: 9500,
        merchantCustomKey: customKey,
        merchantId: input.merchant?.id ? String(input.merchant.id) : (input.cfg?.merchant_id ? String(input.cfg.merchant_id) : null)
      });
      if (!gemRes?.rawText) return null;
      rawText = gemRes.rawText;
    } else {
      const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: systemPrompt },
        ...recentHistory.map((h) => ({
          role: (h.sender === 'CUSTOMER' ? 'user' : 'assistant') as 'user' | 'assistant',
          content: h.body.slice(0, 360)
        })),
        { role: 'user', content: `[Cliente: ${input.customerName}] ${input.text}` }
      ];

      const res = await fetch(`${resolved.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resolved.apiKey}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
          model: resolved.model,
          temperature: 0.3,
          max_tokens: 700,
          response_format: { type: 'json_object' },
          messages
        })
      });
      if (!res.ok) return null;
      const json = (await res.json()) as any;
      rawText = String(json?.choices?.[0]?.message?.content || '').trim();
    }

    if (!rawText) return null;
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const jsonSlice = cleaned.startsWith('{') ? cleaned : cleaned.slice(cleaned.indexOf('{'), cleaned.lastIndexOf('}') + 1);
    const parsed = JSON.parse(jsonSlice) as Record<string, any>;
    const validCatalogIds = new Set(input.catalog.map((p) => p.product_id));
    const productId = typeof parsed.product_id === 'string' && validCatalogIds.has(parsed.product_id) ? parsed.product_id : null;
    const qty = Number.isInteger(Number(parsed.qty)) ? Math.max(1, Math.min(20, Number(parsed.qty))) : 1;
    const selectedVariant =
      typeof parsed.selected_variant === 'string' && parsed.selected_variant.trim()
        ? parsed.selected_variant.trim().slice(0, 80)
        : null;
    const buttons: WhatsAppReplyButton[] = Array.isArray(parsed.buttons)
      ? parsed.buttons
          .filter((b: any) => typeof b?.id === 'string' && typeof b?.title === 'string')
          .slice(0, 3)
          .map((b: any) => ({ id: b.id.slice(0, 64), title: b.title.slice(0, 20) }))
      : [];

    const allowedIntents = new Set([
      'GREETING',
      'CATALOG',
      'PRODUCT_INFO',
      'ORDER',
      'ORDER_STATUS',
      'QUOTE',
      'OFFERS',
      'FAQ',
      'HANDOFF',
      'PERSONAL',
      'OTHER'
    ]);
    const intentRaw = String(parsed.intent || 'OTHER').toUpperCase();
    const intent = (allowedIntents.has(intentRaw) ? intentRaw : 'OTHER') as AgentBrainDecision['intent'];

    return {
      engine: resolved.provider,
      intent,
      reply: typeof parsed.reply === 'string' && parsed.reply.trim() ? parsed.reply.trim().slice(0, 1200) : null,
      productId,
      qty,
      selectedVariant,
      shouldCreateOrder: Boolean(parsed.should_create_order && productId),
      shouldSendPhoto: Boolean(parsed.should_send_photo && productId),
      isPersonal: Boolean(parsed.is_personal || intent === 'PERSONAL'),
      buttons
    };
  } catch {
    return null;
  }
}

/**
 * Motor local inteligente v5.6:
 * Personalización automática por comercio, memoria de conversación, búsqueda semántica vectorial,
 * seguimiento real de pedidos, cotizador con envío, ofertas, presupuesto, variantes y políticas.
 */
function runSmartLocalBrain(input: AgentBrainInput): AgentBrainDecision {
  const {
    cfg,
    merchant,
    customerName,
    text,
    buttonReplyId,
    catalog,
    storeUrl,
    storeContext,
    deliverySummary,
    deliveryMethods,
    customerContext,
    history,
    isAfterHoursNote
  } = input;
  const norm = stripAccents(text);
  const persona = buildMerchantPersona(merchant, cfg, storeContext);
  const firstName = customerName.split(/\s+/)[0] || customerName;
  const greet =
    cfg.tone === 'PROFESIONAL'
      ? `Estimado/a ${firstName},`
      : cfg.tone === 'DIRECTO'
        ? `Hola ${firstName}:`
        : customerContext?.isReturning && history.length === 0
          ? `¡Qué gusto saludarte de nuevo, ${firstName}!`
          : `¡Hola ${firstName}!`;
  const afterNote = isAfterHoursNote
    ? `\n_Nota: estamos fuera de horario (${cfg.schedule_text || 'Lun–Sáb'}); coordinamos tu despacho apenas abramos._`
    : '';
  const inStock = catalog.filter((p) => p.available_stock === null || p.available_stock > 0);

  // 1. Derivación a asesor humano / reclamos
  if (buttonReplyId === 'HUMAN' || /\b(asesor|humano|duen[oa]|hablar con alguien|reclamo|queja|problema con mi)\b/i.test(norm)) {
    return {
      engine: 'SMART_LOCAL',
      intent: 'HANDOFF',
      reply: `Perfecto ${firstName}, acabo de avisar al equipo de *${persona.storeName}* para que te atienda directamente por aquí.`,
      productId: null,
      qty: 1,
      shouldCreateOrder: false,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: []
    };
  }

  // 2. Seguimiento real de pedidos / boleta / código de entrega
  if (
    /\b(mi pedido|mis pedidos|como va|estado de|ya enviaron|ya salio|despacharon|rastreo|seguimiento|mi boleta|mi codigo|codigo de entrega|ord_[a-z0-9]+)\b/i.test(
      norm
    )
  ) {
    const recent = customerContext?.recentOrders || [];
    if (recent.length > 0) {
      const explicitId = /\b(ord_[a-z0-9_-]+)\b/i.exec(text)?.[1];
      const target = (explicitId ? recent.find((o) => o.id.toLowerCase() === explicitId.toLowerCase()) : null) || recent[0];
      const lines = [
        `${greet} Aquí tienes el estado actualizado de tu pedido *${target.id}*:`,
        `• *Resumen:* ${target.items_summary} (${formatSoles(target.total_cents)})`,
        `• *Estado:* ${orderStatusLabelEs(target.status)}`
      ];
      if (target.pay360_code && (target.status === 'PENDING' || target.status === 'PENDING_PAYMENT')) {
        lines.push(`• *Código 360 Pay:* *${target.pay360_code}* (puedes pagarlo desde Yape o tu banco → Pago de servicios → 360pay).`);
      }
      if (target.delivery_code && (target.status === 'SHIPPED' || target.status === 'ACCEPTED')) {
        lines.push(`• *Código de entrega:* *${target.delivery_code}* (muéstralo al recibir tu pedido).`);
      }
      if (target.boleta_number) {
        lines.push(`• *Boleta electrónica:* ${target.boleta_number}`);
      }
      if (storeUrl) lines.push(`Ver seguimiento completo: ${storeUrl}?order=${target.id}`);
      return {
        engine: 'SMART_LOCAL',
        intent: 'ORDER_STATUS',
        reply: `${lines.join('\n')}${afterNote}`,
        productId: null,
        qty: 1,
        shouldCreateOrder: false,
        shouldSendPhoto: false,
        isPersonal: false,
        buttons: [
          { id: 'CATALOG', title: 'Ver catálogo' },
          { id: 'HUMAN', title: 'Hablar con asesor' }
        ]
      };
    }
    return {
      engine: 'SMART_LOCAL',
      intent: 'ORDER_STATUS',
      reply: `${greet} Aún no encuentro pedidos registrados con tu número en *${persona.storeName}*. Si compraste con otro número o tienes tu código *ord_...*, compártemelo o te conecto con un asesor.${afterNote}`,
      productId: null,
      qty: 1,
      shouldCreateOrder: false,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: [
        { id: 'CATALOG', title: 'Ver catálogo' },
        { id: 'HUMAN', title: 'Hablar con asesor' }
      ]
    };
  }

  // 3. Políticas de cambios, devoluciones y garantía
  if (/\b(cambio|cambios|devolucion|devoluciones|devolver|garantia|reembolso)\b/i.test(norm)) {
    const days = storeContext?.return_window_days || 7;
    const policy =
      storeContext?.return_policy_text?.trim() ||
      `Aceptamos cambios y devoluciones dentro de los ${days} días calendario presentando tu comprobante y el producto en buen estado.`;
    return {
      engine: 'SMART_LOCAL',
      intent: 'FAQ',
      reply: `${greet} Sobre cambios y devoluciones en *${persona.storeName}*:\n${policy}${afterNote}`,
      productId: null,
      qty: 1,
      shouldCreateOrder: false,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: [
        { id: 'CATALOG', title: 'Ver catálogo' },
        { id: 'HUMAN', title: 'Hablar con asesor' }
      ]
    };
  }

  // 4. Ofertas, promociones y descuentos
  if (/\b(oferta|ofertas|promo|promos|promocion|promociones|descuento|descuentos|rebaja|liquidacion)\b/i.test(norm)) {
    const discounted = inStock.filter((p) => p.compare_at_price_cents && p.compare_at_price_cents > p.price_cents);
    if (discounted.length > 0) {
      const list = discounted
        .slice(0, 4)
        .map((p) => `• *${p.name}*: ${formatSoles(p.price_cents)}${formatOfferTag(p)}`)
        .join('\n');
      const promoLine = persona.announcement ? `\n*Anuncio:* ${persona.announcement}` : '';
      return {
        engine: 'SMART_LOCAL',
        intent: 'OFFERS',
        reply: `${greet} Estas son nuestras ofertas activas en *${persona.storeName}*:\n${list}${promoLine}${storeUrl ? `\nVer tienda: ${storeUrl}` : ''}${afterNote}`,
        productId: discounted[0].product_id,
        qty: 1,
        shouldCreateOrder: false,
        shouldSendPhoto: false,
        isPersonal: false,
        buttons: [
          ...discounted.slice(0, 2).map((p) => ({ id: `ORDER:${p.product_id}`, title: `Pedir ${formatSoles(p.price_cents)}`.slice(0, 20) })),
          { id: 'CATALOG', title: 'Ver catálogo' }
        ]
      };
    }
    if (persona.announcement) {
      return {
        engine: 'SMART_LOCAL',
        intent: 'OFFERS',
        reply: `${greet} En *${persona.storeName}* tenemos vigente: *${persona.announcement}*.${inStock.length ? `\nDestacado: *${inStock[0].name}* a ${formatSoles(inStock[0].price_cents)}.` : ''}${storeUrl ? `\nTienda: ${storeUrl}` : ''}${afterNote}`,
        productId: null,
        qty: 1,
        shouldCreateOrder: false,
        shouldSendPhoto: false,
        isPersonal: false,
        buttons: [
          { id: 'CATALOG', title: 'Ver catálogo' },
          { id: 'HUMAN', title: 'Hablar con asesor' }
        ]
      };
    }
  }

  // 5. Filtro por presupuesto ("menos de S/ 80", "hasta 50 soles", "más barato / económico")
  const maxBudgetMatch = /\b(?:menos\s+de|hasta|maximo|bajo|presupuesto(?:\s+de)?)\s*(?:s\/\.?\s*)?(\d{1,4})(?:\.\d{1,2})?\b/i.exec(norm);
  const asksCheapest = /\b(barat[oa]s?|economic[oa]s?|mas\s+comodo|menor\s+precio)\b/i.test(norm);
  if ((maxBudgetMatch || asksCheapest) && inStock.length > 0 && !buttonReplyId) {
    const budgetCents = maxBudgetMatch ? Number(maxBudgetMatch[1]) * 100 : null;
    const filtered = budgetCents
      ? inStock.filter((p) => p.price_cents <= budgetCents).sort((a, b) => b.price_cents - a.price_cents)
      : [...inStock].sort((a, b) => a.price_cents - b.price_cents);
    if (filtered.length > 0) {
      const picks = filtered.slice(0, 4);
      const lines = picks.map((p) => `• *${p.name}*: ${formatSoles(p.price_cents)}${formatOfferTag(p)}`).join('\n');
      const header = budgetCents
        ? `${greet} Estas opciones de *${persona.storeName}* entran en tu presupuesto (hasta ${formatSoles(budgetCents)}):`
        : `${greet} Estas son nuestras opciones más accesibles en *${persona.storeName}*:`;
      return {
        engine: 'SMART_LOCAL',
        intent: 'CATALOG',
        reply: `${header}\n${lines}${storeUrl ? `\nTienda: ${storeUrl}` : ''}${afterNote}`,
        productId: picks[0].product_id,
        qty: 1,
        shouldCreateOrder: false,
        shouldSendPhoto: false,
        isPersonal: false,
        buttons: [
          ...picks.slice(0, 2).map((p) => ({ id: `ORDER:${p.product_id}`, title: p.name.slice(0, 20) })),
          { id: 'HUMAN', title: 'Hablar con asesor' }
        ]
      };
    }
  }

  // 6. Emparejamiento de producto (directo, semántico o por memoria conversacional)
  const hit = findBestProduct(text, catalog, buttonReplyId, history);
  const matched = hit?.item;
  const qty = extractQuantity(text);
  const selectedVariant = detectSelectedVariant(text, matched);

  const buyIntent =
    Boolean(buttonReplyId?.startsWith('ORDER:')) ||
    /\b(quiero|dame|damel[oa]|llevo|me lo llevo|comprar|pedido|pedir|pido|mandame|enviame|confirm|separa|reserva|voy a pagar|lo tomo)\b/i.test(
      norm
    );
  const quoteIntent =
    !buyIntent && /\b(cuanto\s+(?:sale|salen|cuesta|cuestan|seria|es)|cotiz|total\s+con|con\s+(?:envio|delivery))\b/i.test(norm);
  const variantAskIntent = /\b(talla|tallas|color|colores|modelo|modelos|variante|opciones|medida|medidas)\b/i.test(norm);

  if (matched && buyIntent) {
    return {
      engine: 'SMART_LOCAL',
      intent: 'ORDER',
      reply: null, // agentInbound construye el mensaje exacto con stock/360 Pay o Yape
      productId: matched.product_id,
      qty,
      selectedVariant,
      shouldCreateOrder: true,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: [{ id: 'HUMAN', title: 'Hablar con asesor' }]
    };
  }

  // 7. Cotizador inteligente (cantidad × precio + envío local real)
  if (matched && quoteIntent) {
    const subtotal = matched.price_cents * qty;
    const localDel = deliveryMethods?.find((d) => d.type === 'LOCAL');
    const includeDelivery = /\b(envio|delivery|despacho|domicilio)\b/i.test(norm) && Boolean(localDel);
    const fee = includeDelivery ? Number(localDel?.fee_cents || 0) : 0;
    const total = subtotal + fee;
    const stockNote =
      matched.available_stock !== null
        ? matched.available_stock < qty
          ? `\nOjo: actualmente contamos con *${matched.available_stock}* unidad${matched.available_stock === 1 ? '' : 'es'} en stock.`
          : ` (stock disponible: ${matched.available_stock})`
        : '';
    const varLine = formatProductVariants(matched);
    const lines = [
      `${greet} Cotización para *${qty > 1 ? `${qty}x ` : ''}${matched.name}*${selectedVariant ? ` (${selectedVariant})` : ''}:`,
      `• Subtotal: *${formatSoles(subtotal)}* (${formatSoles(matched.price_cents)} c/u)${stockNote}`
    ];
    if (includeDelivery && localDel) {
      lines.push(`• ${localDel.label || 'Delivery local'}: *${fee > 0 ? formatSoles(fee) : 'Gratis'}*${localDel.eta_text ? ` (${localDel.eta_text})` : ''}`);
      lines.push(`• *Total estimado:* *${formatSoles(total)}*`);
    } else if (deliverySummary) {
      lines.push(`• Entregas: ${deliverySummary}`);
    }
    if (varLine && !selectedVariant) lines.push(`• Opciones disponibles: ${varLine}`);
    lines.push('Si deseas reservarlo ahora, toca el botón o dime *"Quiero pedirlo"*.');

    return {
      engine: 'SMART_LOCAL',
      intent: 'QUOTE',
      reply: `${lines.join('\n')}${afterNote}`,
      productId: matched.product_id,
      qty,
      selectedVariant,
      shouldCreateOrder: false,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: [
        { id: `ORDER:${matched.product_id}`, title: `Pedir ${formatSoles(subtotal)}`.slice(0, 20) },
        { id: 'CATALOG', title: 'Ver catálogo' },
        { id: 'HUMAN', title: 'Hablar con asesor' }
      ]
    };
  }

  // 8. Información enriquecida de producto (incluye variantes, ofertas, descripción y stock)
  if (matched) {
    const varLine = formatProductVariants(matched);
    const stockNote =
      matched.available_stock === null
        ? 'Disponible para entrega inmediata'
        : matched.available_stock > 0
          ? `Stock disponible: ${matched.available_stock} und.`
          : 'Agotado en este momento';
    const lines = [
      `${greet} *${matched.name}* — *${formatSoles(matched.price_cents)}*${formatOfferTag(matched)}`,
      matched.description ? matched.description.slice(0, 180) : null,
      varLine ? `• *Opciones:* ${varLine}` : variantAskIntent ? '• Disponible en presentación estándar (puedo confirmarte detalles con un asesor).' : null,
      `• *Disponibilidad:* ${stockNote}`,
      storeUrl ? `• Tienda online: ${storeUrl}?p=${matched.product_id}` : null,
      `¿Te gustaría pedirlo${varLine && !selectedVariant ? ' (indícame tu talla/opción preferida)' : ''}? Responde *"Quiero ${matched.name}"* o toca el botón.`
    ].filter(Boolean);

    return {
      engine: 'SMART_LOCAL',
      intent: 'PRODUCT_INFO',
      reply: `${lines.join('\n')}${afterNote}`,
      productId: matched.product_id,
      qty,
      selectedVariant,
      shouldCreateOrder: false,
      shouldSendPhoto: Boolean(cfg.auto_send_photos !== false),
      isPersonal: false,
      buttons: [
        { id: `ORDER:${matched.product_id}`, title: `Pedir ${formatSoles(matched.price_cents)}`.slice(0, 20) },
        { id: 'CATALOG', title: 'Ver catálogo' },
        { id: 'HUMAN', title: 'Hablar con asesor' }
      ]
    };
  }

  // 9. FAQs de envío / zonas / ubicación
  if (/\b(delivery|envio|envios|entrega|entregas|donde|ubicacion|direccion|distrito|provincia|recojo)\b/i.test(norm)) {
    const loc = [merchant.address, merchant.district].filter(Boolean).join(', ');
    const methodDetails = deliveryMethods?.length
      ? deliveryMethods
          .map((d) => {
            const label = d.label || (d.type === 'PICKUP' ? 'Recojo en tienda' : d.type === 'LOCAL' ? 'Delivery local' : 'Envío a provincia');
            const fee = Number(d.fee_cents) > 0 ? formatSoles(Number(d.fee_cents)) : 'Gratis';
            const zones = d.zones?.length ? ` · Zonas: ${d.zones.join(', ')}` : '';
            return `• *${label}:* ${fee}${d.eta_text ? ` (${d.eta_text})` : ''}${zones}`;
          })
          .join('\n')
      : deliverySummary
        ? `• *Entregas:* ${deliverySummary}`
        : '• Hacemos entregas coordinadas y recojo en tienda.';
    const details = [
      methodDetails,
      loc ? `• *Ubicación:* ${loc}` : null,
      `• *Horario:* ${cfg.schedule_text || 'Lun a Sáb · 8:00 a 20:00'}`,
      storeUrl ? `• *Tienda online:* ${storeUrl}` : null
    ]
      .filter(Boolean)
      .join('\n');
    return {
      engine: 'SMART_LOCAL',
      intent: 'FAQ',
      reply: `${greet} Así entregamos tus pedidos en *${persona.storeName}*:\n${details}${afterNote}`,
      productId: null,
      qty: 1,
      shouldCreateOrder: false,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: [
        { id: 'CATALOG', title: 'Ver catálogo' },
        { id: 'HUMAN', title: 'Hablar con asesor' }
      ]
    };
  }

  if (/\b(horario|hora|abren|cierran|atienden)\b/i.test(norm)) {
    return {
      engine: 'SMART_LOCAL',
      intent: 'FAQ',
      reply: `${greet} En *${persona.storeName}* atendemos *${cfg.schedule_text || 'Lun a Sáb · 8:00 a 20:00'}*.${storeUrl ? `\nPuedes comprar 24/7 en nuestra tienda: ${storeUrl}` : ''}${afterNote}`,
      productId: null,
      qty: 1,
      shouldCreateOrder: false,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: [
        { id: 'CATALOG', title: 'Ver catálogo' },
        { id: 'HUMAN', title: 'Hablar con asesor' }
      ]
    };
  }

  if (/\b(pago|pagos|yape|plin|tarjeta|boleta|factura|metodo|transferencia)\b/i.test(norm)) {
    const isFormal = merchant.ruc_verified === true;
    const payText =
      isFormal && cfg.accept_kuota_payments
        ? 'Aceptamos *Yape, Plin, bancos (360 Pay) y tarjetas*, con *boleta electrónica automática*.'
        : `Aceptamos *Yape y Plin* al instante (${cfg.yape_qr_label || persona.storeName}).`;
    return {
      engine: 'SMART_LOCAL',
      intent: 'FAQ',
      reply: `${greet} ${payText}${storeUrl ? `\nMira el catálogo y paga directo aquí: ${storeUrl}` : ''}${afterNote}`,
      productId: null,
      qty: 1,
      shouldCreateOrder: false,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: [
        { id: 'CATALOG', title: 'Ver catálogo' },
        { id: 'HUMAN', title: 'Hablar con asesor' }
      ]
    };
  }

  // 10. Saludo o catálogo personalizado por comercio
  const isCatalogReq = buttonReplyId === 'CATALOG' || /\b(catalogo|productos|lista|menu|ver|que tienen|que venden)\b/i.test(norm);
  if (inStock.length > 0) {
    const top = inStock
      .slice(0, 4)
      .map((p) => {
        const varPreview = p.variants?.length ? ` · ${p.variants[0].name}: ${p.variants[0].options.slice(0, 3).join('/')}` : '';
        return `• *${p.name}*: ${formatSoles(p.price_cents)}${formatOfferTag(p)}${varPreview}`;
      })
      .join('\n');
    const promoLine = persona.announcement ? `\n*Destacado:* ${persona.announcement}` : '';
    const intro = isCatalogReq
      ? `${greet} Este es el catálogo disponible en *${persona.storeName}*:`
      : `${greet} Soy ${cfg.agent_name || 'el asistente'} de *${persona.storeName}*${persona.tagline ? ` — ${persona.tagline}` : ''}. Te comparto lo más pedido hoy:`;
    return {
      engine: 'SMART_LOCAL',
      intent: isCatalogReq ? 'CATALOG' : 'GREETING',
      reply: `${intro}\n${top}${promoLine}${storeUrl ? `\n\nCatálogo completo: ${storeUrl}` : ''}\nDime qué buscas, tu presupuesto o toca una opción para pedir.${afterNote}`,
      productId: null,
      qty: 1,
      shouldCreateOrder: false,
      shouldSendPhoto: false,
      isPersonal: false,
      buttons: [
        ...inStock.slice(0, 2).map((p) => ({ id: `ORDER:${p.product_id}`, title: p.name.slice(0, 20) })),
        { id: 'HUMAN', title: 'Hablar con asesor' }
      ]
    };
  }

  return {
    engine: 'SMART_LOCAL',
    intent: isCatalogReq ? 'CATALOG' : 'GREETING',
    reply: `${greet} Soy ${cfg.agent_name || 'el asistente'} de *${persona.storeName}*.${storeUrl ? ` Visita nuestra tienda: ${storeUrl}` : ''} Cuéntame qué buscas y te ayudo al instante.${afterNote}`,
    productId: null,
    qty: 1,
    shouldCreateOrder: false,
    shouldSendPhoto: false,
    isPersonal: false,
    buttons: [{ id: 'HUMAN', title: 'Hablar con asesor' }]
  };
}

/** Decide la mejor respuesta combinando LLM generativo (Gemini → OpenAI fallback) con motor local inteligente v5.6. */
export async function generateAgentDecision(input: AgentBrainInput): Promise<AgentBrainDecision> {
  // Las pulsaciones exactas de botones ORDER:/HUMAN se resuelven en 0 ms sin gastar tokens LLM
  if (!input.forceDeterministic && !input.buttonReplyId && process.env.NODE_ENV !== 'test') {
    const resolved = resolveAiProvider(input.cfg);
    if (resolved.provider !== 'SMART_LOCAL' && resolved.apiKey) {
      const llm = await callSingleProvider(
        { provider: resolved.provider, apiKey: resolved.apiKey, model: resolved.model, baseUrl: resolved.baseUrl },
        input
      );
      if (llm) return llm;
      if (resolved.fallback) {
        const fb = await callSingleProvider(resolved.fallback, input);
        if (fb) return fb;
      }
    }
  }
  return runSmartLocalBrain(input);
}

/** Estado del motor IA configurado (sin filtrar nunca la API key). */
export function describeAiBrainStatus(cfg: Record<string, any>) {
  const resolved = resolveAiProvider(cfg);
  return {
    ai_enabled: cfg?.ai_enabled !== false,
    provider_preference: String(cfg?.ai_provider || 'AUTO').toUpperCase(),
    active_engine: resolved.provider,
    model: resolved.model,
    has_custom_api_key: Boolean(cfg?.ai_api_key_enc),
    has_platform_ai_key: Boolean(hasPlatformGeminiKey() || (process.env.OPENAI_API_KEY || '').trim())
  };
}
