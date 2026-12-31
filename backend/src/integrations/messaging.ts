// Adaptador productivo de mensajería: Meta WhatsApp Business Cloud API v21.0 + Twilio SMS OTP.
// Soporta credenciales Meta Cloud API por comercio (multi-tenant) y fallback a credenciales de plataforma.
// Cuando las credenciales no están configuradas (dev/test), opera en modo SANDBOX sin lanzar error.
import crypto from 'node:crypto';
import { config, isProductionEnv } from '../security/config.js';
import { consumeServiceQuota, ServiceQuotaError } from '../services/usageCaps.service.js';
import { checkSmsDailyBudgetAvailable } from '../services/otpGuard.service.js';

export interface MessagingResult {
  delivered: boolean;
  provider: 'META_WHATSAPP' | 'TWILIO_SMS' | 'SANDBOX';
  simulated: boolean;
  message_id?: string;
  error?: string;
  error_code?: number | string;
  raw_error?: string;
}

export interface MessagingSendOptions {
  merchantId?: string | null;
  skipQuota?: boolean;
}

/** Códigos de error Meta de configuración/política que JAMÁS deben disparar respaldo a SMS. */
export const NON_SMS_FALLBACK_ERROR_CODES = new Set<number | string>([
  190,
  132001,
  131047,
  100,
  '190',
  '132001',
  '131047',
  '100',
  'WHATSAPP_NOT_CONFIGURED',
  'NOT_CONFIGURED',
  'SERVICE_QUOTA_EXCEEDED',
  'SMS_BUDGET_EXCEEDED'
]);

export interface MetaCloudCredentials {
  phoneNumberId: string;
  accessToken: string;
}

export interface WhatsAppReplyButton {
  id: string;
  title: string;
}

const META_GRAPH_VERSION = process.env.WHATSAPP_API_VERSION || 'v21.0';

/** Limpia un Access Token pegado desde Meta for Developers (quita "Bearer ", comillas, saltos y espacios). */
export function sanitizeMetaAccessToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  // Quita comillas envolventes si el usuario copió desde JSON o curl
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  // Quita prefijo "Authorization:" y/o "Bearer "
  s = s.replace(/^authorization\s*:\s*/i, '').replace(/^bearer\s+/i, '');
  // Quita espacios, tabs y saltos de línea accidentales al copiar desde móvil
  s = s.replace(/\s+/g, '');
  return s;
}

/** Traduce errores crudos de Meta Graph API a mensajes accionables en español. */
export function humanizeMetaError(rawMessage: string, code?: number, subcode?: number): string {
  const msg = (rawMessage || '').trim();
  const lower = msg.toLowerCase();

  if (lower.includes('cannot parse access token')) {
    return 'Access Token mal formado. Copia el «Token de acceso» que empieza con EAA… en Meta for Developers → WhatsApp → Configuración de la API (no pegues el Verify Token, el App Secret ni la palabra Bearer).';
  }
  if (code === 190 && (subcode === 463 || lower.includes('expired'))) {
    return 'Tu Access Token temporal de Meta expiró (dura 24 h). Genera uno nuevo en Meta for Developers → WhatsApp → Configuración de la API o crea un token permanente de Usuario del Sistema.';
  }
  if (code === 190 || lower.includes('invalid oauth access token') || lower.includes('error validating access token')) {
    return 'Meta rechazó el Access Token (código 190). Verifica que copiaste completo el token «EAA…» de tu app en Meta for Developers → WhatsApp → Configuración de la API.';
  }
  if (code === 131030 || lower.includes('not in allowed list')) {
    return 'Tu número destino aún no está autorizado en el número de pruebas de Meta (#131030). Agrégalo en Meta for Developers → WhatsApp → Configuración de la API → «Para» → Administrar lista de números.';
  }
  if (code === 131047 || lower.includes('re-engagement') || lower.includes('more than 24 hours')) {
    return 'Ventana de 24 h cerrada (#131047). Escribe primero «Hola» desde tu WhatsApp al número del bot o prueba enviando la plantilla hello_world.';
  }
  if (code === 131026 || lower.includes('undeliverable')) {
    return 'WhatsApp no pudo entregar el mensaje (#131026). Verifica que el número tenga WhatsApp activo y esté autorizado en Meta.';
  }
  if (code === 100 && (lower.includes('does not exist') || lower.includes('unsupported') || lower.includes('missing permissions'))) {
    return 'El Phone Number ID no existe o no coincide con este Access Token (#100). Copia el «Identificador de número de teléfono» exacto desde Meta for Developers → WhatsApp → Configuración de la API.';
  }
  return msg || 'Meta Cloud API devolvió un error al procesar la solicitud.';
}

const normalizeE164 = (phone: string): string => {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 9 && digits.startsWith('9')) return `51${digits}`;
  if (digits.length === 11 && digits.startsWith('51')) return digits;
  return digits;
};

export function resolveMetaCredentials(creds?: Partial<MetaCloudCredentials> | null): MetaCloudCredentials | null {
  const phoneNumberId = (creds?.phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const accessToken = sanitizeMetaAccessToken(creds?.accessToken || process.env.WHATSAPP_ACCESS_TOKEN || '');
  if (!phoneNumberId || !accessToken) return null;
  return { phoneNumberId, accessToken };
}

export function whatsappCloudEnabled(creds?: Partial<MetaCloudCredentials> | null): boolean {
  return resolveMetaCredentials(creds) !== null;
}

export function twilioSmsEnabled(): boolean {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);
}

/** Verifica firma HMAC-SHA256 `X-Hub-Signature-256` del webhook de Meta WhatsApp Cloud API. */
export function verifyMetaSignature(rawBody: string | Buffer, signatureHeader: string | undefined): boolean {
  const secret = (process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || '').trim();
  if (!secret) {
    // SEC-09: nunca fallar abierto en producción aunque KUOTA_SANDBOX=1 esté activo.
    if (!config.isProd && process.env.NODE_ENV !== 'production') {
      return true;
    }
    return false;
  }
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  if (expected.length !== signatureHeader.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
}

/** Valida en vivo Phone Number ID + Access Token contra Meta Graph API antes de guardarlos. */
export async function verifyMetaCloudCredentials(creds: MetaCloudCredentials): Promise<{
  ok: true;
  displayPhone?: string;
  verifiedName?: string;
} | {
  ok: false;
  error: string;
  error_code?: number;
}> {
  const phoneNumberId = creds.phoneNumberId.trim();
  const accessToken = sanitizeMetaAccessToken(creds.accessToken);
  if (process.env.NODE_ENV === 'test' && accessToken.startsWith('EAATEST_')) {
    return { ok: true, displayPhone: '+51 987 111 222', verifiedName: 'Kuota Test Store' };
  }
  try {
    const res = await fetch(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}?fields=id,display_phone_number,verified_name`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8000)
      }
    );
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      const code = typeof json?.error?.code === 'number' ? json.error.code : undefined;
      const subcode = typeof json?.error?.error_subcode === 'number' ? json.error.error_subcode : undefined;
      const raw = typeof json?.error?.message === 'string' ? json.error.message : `HTTP ${res.status}`;
      return { ok: false, error: humanizeMetaError(raw, code, subcode), error_code: code };
    }
    return {
      ok: true,
      displayPhone: typeof json?.display_phone_number === 'string' ? json.display_phone_number : undefined,
      verifiedName: typeof json?.verified_name === 'string' ? json.verified_name : undefined
    };
  } catch (e: any) {
    return { ok: false, error: `No pudimos conectar con Meta Graph API para validar el token: ${e?.message || 'Error de red'}` };
  }
}

async function postMetaMessages(
  payload: Record<string, unknown>,
  creds?: Partial<MetaCloudCredentials> | null,
  opts?: MessagingSendOptions
): Promise<MessagingResult> {
  const hasMerchantCreds = Boolean(creds?.phoneNumberId?.trim() && sanitizeMetaAccessToken(creds?.accessToken || ''));
  const resolved = resolveMetaCredentials(creds);
  if (!opts?.skipQuota) {
    // Frente 4: contar el envío ANTES de salir a la red; si el comercio aporta sus credenciales Meta,
    // no consume cuota de plataforma (se priorizan las credenciales propias del comercio).
    await consumeServiceQuota({
      merchantId: opts?.merchantId ?? '__platform__',
      service: 'WHATSAPP',
      usesPlatformCredential: !hasMerchantCreds
    });
  }
  if (!resolved) {
    return {
      delivered: false,
      provider: 'SANDBOX',
      simulated: true,
      error_code: 'WHATSAPP_NOT_CONFIGURED',
      error: 'WhatsApp Cloud API no está configurado.',
      message_id: `wamid.sbx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
    };
  }
  if (process.env.NODE_ENV === 'test' && resolved.accessToken.startsWith('EAATEST_')) {
    return {
      delivered: true,
      provider: 'META_WHATSAPP',
      simulated: false,
      message_id: `wamid.test_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
    };
  }
  try {
    const res = await fetch(`https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(resolved.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resolved.accessToken}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        ...payload
      })
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      const code = typeof json?.error?.code === 'number' ? json.error.code : undefined;
      const subcode = typeof json?.error?.error_subcode === 'number' ? json.error.error_subcode : undefined;
      const raw = typeof json?.error?.message === 'string' ? json.error.message : `HTTP ${res.status}`;
      return {
        delivered: false,
        provider: 'META_WHATSAPP',
        simulated: false,
        error: humanizeMetaError(raw, code, subcode),
        error_code: code,
        raw_error: raw
      };
    }
    return { delivered: true, provider: 'META_WHATSAPP', simulated: false, message_id: json?.messages?.[0]?.id };
  } catch (e: any) {
    return { delivered: false, provider: 'META_WHATSAPP', simulated: false, error_code: 'NETWORK_ERROR', error: e?.message || 'Network error' };
  }
}

/** Envía una plantilla oficial de Meta WhatsApp (por defecto `hello_world`) para abrir la ventana de 24 h. */
export async function sendWhatsAppTemplate(
  toPhone: string,
  templateName = 'hello_world',
  languageCode = 'en_US',
  creds?: Partial<MetaCloudCredentials> | null,
  opts?: MessagingSendOptions
): Promise<MessagingResult> {
  const to = normalizeE164(toPhone);
  return postMetaMessages(
    {
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode }
      }
    },
    creds,
    opts
  );
}

/** Envía un mensaje de texto por Meta WhatsApp Business Cloud API v21.0. */
export async function sendWhatsAppText(
  toPhone: string,
  body: string,
  creds?: Partial<MetaCloudCredentials> | null,
  opts?: MessagingSendOptions
): Promise<MessagingResult> {
  const to = normalizeE164(toPhone);
  return postMetaMessages(
    {
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: true, body: body.slice(0, 4000) }
    },
    creds,
    opts
  );
}

/**
 * Envía un mensaje interactivo con botones de respuesta rápida en WhatsApp (Meta Cloud API v21.0).
 * Permite que el cliente compre, pida catálogo o hable con el dueño sin salir de WhatsApp.
 */
export async function sendWhatsAppInteractiveButtons(
  toPhone: string,
  body: string,
  buttons: WhatsAppReplyButton[],
  footer?: string,
  creds?: Partial<MetaCloudCredentials> | null,
  opts?: MessagingSendOptions
): Promise<MessagingResult> {
  const to = normalizeE164(toPhone);
  const validButtons = buttons
    .filter((b) => b.id.trim() && b.title.trim())
    .slice(0, 3)
    .map((b) => ({
      type: 'reply',
      reply: { id: b.id.trim().slice(0, 256), title: b.title.trim().slice(0, 20) }
    }));

  if (!validButtons.length) {
    return sendWhatsAppText(toPhone, body, creds, opts);
  }

  return postMetaMessages(
    {
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body.slice(0, 1024) },
        ...(footer ? { footer: { text: footer.slice(0, 60) } } : {}),
        action: { buttons: validButtons }
      }
    },
    creds,
    opts
  );
}

/** Envía una imagen de producto con pie de foto por Meta WhatsApp Business Cloud API v21.0. */
export async function sendWhatsAppImage(
  toPhone: string,
  imageUrl: string,
  caption: string,
  creds?: Partial<MetaCloudCredentials> | null,
  opts?: MessagingSendOptions
): Promise<MessagingResult> {
  if (!/^https:\/\//i.test(imageUrl)) {
    return sendWhatsAppText(toPhone, caption, creds, opts);
  }
  const to = normalizeE164(toPhone);
  return postMetaMessages(
    {
      recipient_type: 'individual',
      to,
      type: 'image',
      image: { link: imageUrl, caption: caption.slice(0, 1024) }
    },
    creds,
    opts
  );
}

/**
 * Intercambia el código OAuth de Meta Embedded Signup (Tech Provider) por un Access Token
 * de negocio, detecta WABA / Phone Number ID si faltan y suscribe la WABA al webhook de Kuota.
 */
export async function exchangeMetaEmbeddedSignupCode(input: {
  code: string;
  wabaId?: string;
  phoneNumberId?: string;
  displayPhone?: string;
}): Promise<{
  ok: true;
  accessToken: string;
  wabaId: string;
  phoneNumberId: string;
  displayPhone: string | null;
  webhookSubscribed: boolean;
} | { ok: false; error: string }> {
  const code = input.code.trim();
  if (!code) return { ok: false, error: 'Falta el código OAuth de Meta Embedded Signup.' };

  if (process.env.NODE_ENV === 'test' && code.startsWith('META_TEST_CODE_')) {
    return {
      ok: true,
      accessToken: `EAATEST_embedded_${code.slice(-8)}`,
      wabaId: input.wabaId?.trim() || '209876543219999',
      phoneNumberId: input.phoneNumberId?.trim() || '109876543219999',
      displayPhone: input.displayPhone?.trim() || '51987111222',
      webhookSubscribed: true
    };
  }

  const appId = (process.env.META_APP_ID || '').trim();
  const appSecret = (process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || '').trim();
  if (!appId || !appSecret) {
    return { ok: false, error: 'Falta configurar META_APP_ID y WHATSAPP_APP_SECRET en el servidor para Embedded Signup.' };
  }

  try {
    const tokUrl = new URL(`https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`);
    tokUrl.searchParams.set('client_id', appId);
    tokUrl.searchParams.set('client_secret', appSecret);
    tokUrl.searchParams.set('code', code);

    const tokRes = await fetch(tokUrl.toString(), { method: 'GET', signal: AbortSignal.timeout(10_000) });
    const tokJson = (await tokRes.json().catch(() => ({}))) as Record<string, any>;
    const accessToken = typeof tokJson?.access_token === 'string' ? tokJson.access_token.trim() : '';
    if (!tokRes.ok || !accessToken) {
      return { ok: false, error: tokJson?.error?.message || 'Meta rechazó el intercambio del código OAuth.' };
    }

    let wabaId = (input.wabaId || '').trim();
    let phoneNumberId = (input.phoneNumberId || '').trim();
    let displayPhone = input.displayPhone?.trim() || null;

    // Resolver WABA si el flujo Embedded Signup no lo devolvió en el evento de sesión
    if (!wabaId) {
      const dbg = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(`${appId}|${appSecret}`)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      const dbgJson = (await dbg.json().catch(() => ({}))) as Record<string, any>;
      const granular = Array.isArray(dbgJson?.data?.granular_scopes) ? dbgJson.data.granular_scopes : [];
      const waScope = granular.find((s: any) => s?.scope === 'whatsapp_business_management' || s?.scope === 'whatsapp_business_messaging');
      if (Array.isArray(waScope?.target_ids) && waScope.target_ids[0]) {
        wabaId = String(waScope.target_ids[0]);
      }
    }

    // Resolver Phone Number ID desde la WABA
    if (wabaId && !phoneNumberId) {
      const pnRes = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(wabaId)}/phone_numbers`,
        { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(8000) }
      );
      const pnJson = (await pnRes.json().catch(() => ({}))) as Record<string, any>;
      const firstPn = Array.isArray(pnJson?.data) ? pnJson.data[0] : null;
      if (firstPn?.id) {
        phoneNumberId = String(firstPn.id);
        displayPhone = displayPhone || String(firstPn.display_phone_number || '');
      }
    }

    if (!phoneNumberId) {
      return { ok: false, error: 'No pudimos detectar tu Phone Number ID de WhatsApp Business. Verifica que tu número esté aprobado en Meta.' };
    }

    // Suscribir automáticamente la WABA del comercio al webhook de Kuota
    let webhookSubscribed = false;
    if (wabaId) {
      const subRes = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(wabaId)}/subscribed_apps`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(8000)
        }
      );
      webhookSubscribed = subRes.ok;
    }

    return { ok: true, accessToken, wabaId, phoneNumberId, displayPhone, webhookSubscribed };
  } catch (e: any) {
    return { ok: false, error: e?.message || 'Error conectando con Meta Graph API.' };
  }
}

/** Marca un mensaje entrante como leído (doble check azul en el WhatsApp del cliente). */
export async function markWhatsAppAsRead(
  wamid: string,
  creds?: Partial<MetaCloudCredentials> | null
): Promise<boolean> {
  const resolved = resolveMetaCredentials(creds);
  if (!resolved || !wamid || wamid.startsWith('wamid.sbx_')) return false;
  if (process.env.NODE_ENV === 'test' && resolved.accessToken.startsWith('EAATEST_')) return true;
  try {
    const res = await fetch(`https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(resolved.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resolved.accessToken}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: wamid
      })
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Envía un SMS por Twilio REST API (respaldo OTP con presupuesto diario estricto y sin fingir entrega). */
export async function sendSms(toPhone: string, body: string, opts?: MessagingSendOptions): Promise<MessagingResult> {
  const to = `+${normalizeE164(toPhone)}`;
  if (!twilioSmsEnabled()) {
    return {
      delivered: false,
      provider: 'SANDBOX',
      simulated: true,
      error_code: 'TWILIO_NOT_CONFIGURED',
      error: 'Twilio SMS no está configurado.',
      message_id: `sms_sbx_${Date.now()}`
    };
  }
  const budget = await checkSmsDailyBudgetAvailable();
  if (!budget.allowed) {
    return {
      delivered: false,
      provider: 'TWILIO_SMS',
      simulated: false,
      error_code: 'SMS_BUDGET_EXCEEDED',
      error: 'Se alcanzó el presupuesto diario de SMS. Intenta por WhatsApp o vuelve mañana.'
    };
  }
  if (!opts?.skipQuota) {
    await consumeServiceQuota({
      merchantId: opts?.merchantId ?? '__platform__',
      service: 'SMS',
      usesPlatformCredential: true
    });
  }
  try {
    const sid = process.env.TWILIO_ACCOUNT_SID!;
    const auth = process.env.TWILIO_AUTH_TOKEN!;
    const from = process.env.TWILIO_FROM_NUMBER!;
    const form = new URLSearchParams({ To: to, From: from, Body: body.slice(0, 1600) });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${auth}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      signal: AbortSignal.timeout(8000),
      body: form.toString()
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      return {
        delivered: false,
        provider: 'TWILIO_SMS',
        simulated: false,
        error_code: json?.code ?? res.status,
        error: json?.message || `HTTP ${res.status}`
      };
    }
    return { delivered: true, provider: 'TWILIO_SMS', simulated: false, message_id: json?.sid };
  } catch (e: any) {
    return { delivered: false, provider: 'TWILIO_SMS', simulated: false, error_code: 'NETWORK_ERROR', error: e?.message || 'Network error' };
  }
}

/**
 * Envía una plantilla oficial de Autenticación (OTP) de Meta WhatsApp Cloud API v21.0.
 * Obligatorio fuera de la ventana de 24 h (usuarios nuevos en Play Store; texto libre falla con #131047).
 * Configura WHATSAPP_OTP_TEMPLATE_NAME (ej. "kuota_otp_auth") y WHATSAPP_OTP_TEMPLATE_LANG (ej. "es_PE" o "es").
 */
export async function sendWhatsAppOtpTemplate(
  toPhone: string,
  code: string,
  creds?: Partial<MetaCloudCredentials> | null,
  opts?: MessagingSendOptions
): Promise<MessagingResult> {
  const to = normalizeE164(toPhone);
  const templateName = (process.env.WHATSAPP_OTP_TEMPLATE_NAME || 'kuota_otp_auth').trim();
  const languageCode = (process.env.WHATSAPP_OTP_TEMPLATE_LANG || 'es').trim();
  const includeCopyButton = process.env.WHATSAPP_OTP_TEMPLATE_HAS_BUTTON !== '0';

  const components: Array<Record<string, unknown>> = [
    {
      type: 'body',
      parameters: [{ type: 'text', text: code }]
    }
  ];
  if (includeCopyButton) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: code }]
    });
  }

  return postMetaMessages(
    {
      recipient_type: 'individual',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        components
      }
    },
    creds,
    opts
  );
}

/**
 * Envía código OTP priorizando plantilla AUTHENTICATION oficial en Meta Cloud API.
 * Frente 2 (Modo Lanzamiento):
 *  - WHATSAPP_OTP_SMS_FALLBACK=0 por defecto (respaldo a SMS apagado).
 *  - Solo cae a SMS si WHATSAPP_OTP_SMS_FALLBACK=1 Y el fallo de WhatsApp es de entrega
 *    (jamás en errores de configuración ni códigos 190, 132001, 131047 o 100).
 *  - `simulated: true` nunca puede contar como entrega en producción.
 */
export async function sendOtpMessage(
  phone: string,
  code: string,
  channel: 'WHATSAPP' | 'SMS' = 'WHATSAPP',
  opts?: MessagingSendOptions
): Promise<MessagingResult> {
  const text = `Tu código de verificación Kuota es: ${code}. Válido por 10 minutos. Nunca lo compartas con nadie.`;
  const smsFallbackEnabled = process.env.WHATSAPP_OTP_SMS_FALLBACK === '1';

  const sendViaWhatsApp = async (): Promise<MessagingResult> => {
    const useTemplate = process.env.WHATSAPP_OTP_USE_TEMPLATE !== '0' && whatsappCloudEnabled();
    if (useTemplate) {
      return sendWhatsAppOtpTemplate(phone, code, undefined, opts);
    }
    return sendWhatsAppText(phone, text, undefined, opts);
  };

  if (channel === 'SMS') {
    const sms = await sendSms(phone, text, opts);
    if (sms.delivered && !sms.simulated) return sms;
    if (isProductionEnv() || sms.error_code === 'SMS_BUDGET_EXCEEDED') return sms;
    return sms;
  }

  const wa = await sendViaWhatsApp();
  if (wa.delivered && !wa.simulated) return wa;

  // Respaldo a SMS apagado por defecto; nunca caer a SMS en errores de configuración o códigos 190/132001/131047/100.
  const canFallbackToSms =
    smsFallbackEnabled &&
    !wa.simulated &&
    wa.provider === 'META_WHATSAPP' &&
    (wa.error_code === undefined || !NON_SMS_FALLBACK_ERROR_CODES.has(wa.error_code)) &&
    twilioSmsEnabled();

  if (canFallbackToSms) {
    return sendSms(phone, text, opts);
  }
  return wa;
}

export { ServiceQuotaError };
