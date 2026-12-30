// Conexión fácil de WhatsApp en backend (v5.15 · sin OpenWA):
//  - POST /whatsapp/quick-connect: 1 toque con el celular del comercio + enlace directo de confirmación
//  - GET  /whatsapp/status: estado en vivo para sincronización automática al volver de WhatsApp/Meta
//  - POST /whatsapp/disconnect: desconexión limpia
//  - POST /test-whatsapp: envío de verificación oficial vía Meta Cloud API
//  - GET  /meta/embedded-signup/config + POST /start + GET /callback (auto-intercambio con state HMAC) + POST /exchange
import crypto from 'node:crypto';
import { Router } from 'express';
import { db } from '../db/database.js';
import { config, secrets } from '../security/config.js';
import { encryptSecret } from '../security/crypto.js';
import { rateLimit } from '../security/guards.js';
import { fail } from '../security/http.js';
import { getMerchantProfile } from '../security/merchantContext.js';
import { nowIso } from '../security/time.js';
import {
  exchangeMetaEmbeddedSignupCode,
  sendWhatsAppTemplate,
  sendWhatsAppText,
  whatsappCloudEnabled,
  type MessagingResult
} from '../integrations/messaging.js';
import {
  cleanPhone,
  ensureAgentConfig,
  merchantMetaCreds,
  requestOrigin
} from '../services/agentMessaging.service.js';

export const agentMetaSignupRouter = Router();
const agentMsgLimiter = rateLimit({ name: 'agent-outbound', windowMs: 60_000, max: 30 });

const STATE_TTL_MS = 15 * 60 * 1000;

function signOAuthState(merchantId: string): string {
  const payload = Buffer.from(JSON.stringify({ m: merchantId, exp: Date.now() + STATE_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', secrets.sessionSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyOAuthState(raw: string): { merchantId: string } | null {
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', secrets.sessionSecret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { m?: string; exp?: number };
    if (!parsed.m || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    return { merchantId: String(parsed.m) };
  } catch {
    return null;
  }
}

function platformPublicWhatsAppE164(): string {
  const raw = (process.env.WHATSAPP_PUBLIC_NUMBER || process.env.KUOTA_WHATSAPP_NUMBER || '51919737886').replace(/\D/g, '');
  if (raw.length === 9 && raw.startsWith('9')) return `51${raw}`;
  return raw || '51919737886';
}

function buildMetaOAuthUrl(origin: string, state?: string): {
  configured: boolean;
  appId: string | null;
  configId: string | null;
  graphVersion: string;
  redirectUri: string;
  oauthUrl: string | null;
} {
  const appId = (process.env.META_APP_ID || '').trim();
  const configId = (process.env.META_EMBEDDED_SIGNUP_CONFIG_ID || '').trim();
  const graphVersion = process.env.WHATSAPP_API_VERSION || 'v21.0';
  const redirectUri = `${origin}/api/v1/agent/meta/embedded-signup/callback`;
  const configured = Boolean(appId && configId);
  const stateParam = state ? `&state=${encodeURIComponent(state)}` : '';
  const oauthUrl = configured
    ? `https://www.facebook.com/${graphVersion}/dialog/oauth?client_id=${encodeURIComponent(appId)}&config_id=${encodeURIComponent(configId)}&response_type=code&override_default_response_type=true&redirect_uri=${encodeURIComponent(redirectUri)}${stateParam}`
    : null;
  return {
    configured,
    appId: appId || null,
    configId: configId || null,
    graphVersion,
    redirectUri,
    oauthUrl
  };
}

function renderCallbackHtml(opts: { ok: boolean; title: string; message: string; phone?: string | null; code?: string | null }): string {
  const deepLink = opts.ok
    ? 'kuota://agent/whatsapp-connected?status=ok'
    : 'kuota://agent/whatsapp-connected?status=error';
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#E6EDFD"><link rel="stylesheet" href="/fonts/kuota-fonts.css"><title>WhatsApp · Kuota</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#E6EDFD;font-family:'Inter',system-ui,sans-serif;color:#0B2545;padding:20px}
.card{max-width:390px;width:100%;background:#FFFEFF;border:1px solid rgba(175,197,246,.7);border-radius:28px;padding:30px 24px;text-align:center;box-shadow:0 8px 24px rgba(11,37,69,.08)}
.ico{width:64px;height:64px;margin:0 auto 16px;border-radius:999px;background:${opts.ok ? '#1A3BB0' : '#0B2545'};color:#FFFEFF;display:flex;align-items:center;justify-content:center;font-size:28px;font-weight:700;font-family:'Plus Jakarta Sans',sans-serif}
h1{font-family:'Plus Jakarta Sans',sans-serif;font-size:21px;font-weight:700;margin:0 0 8px;letter-spacing:-.02em}
p{font-size:14px;color:#4A5F7E;line-height:1.5;margin:0 0 18px}
.pill{display:inline-block;background:#E6EDFD;color:#1A3BB0;font-weight:600;font-size:13px;padding:7px 14px;border-radius:999px;margin-bottom:18px}
.code{font-family:monospace;background:#E6EDFD;color:#0B2545;padding:12px;border-radius:16px;word-break:break-all;font-size:12px;margin:0 0 18px}
a.btn{display:block;padding:15px 20px;border-radius:999px;background:#1A3BB0;color:#FFFEFF;text-decoration:none;font-family:'Plus Jakarta Sans',sans-serif;font-weight:600;font-size:15px}
</style></head><body><div class="card">
<div class="ico">${opts.ok ? '✓' : '!'}</div>
<h1>${esc(opts.title)}</h1>
${opts.phone ? `<div class="pill">${esc(opts.phone)}</div>` : ''}
<p>${esc(opts.message)}</p>
${opts.code ? `<div class="code">${esc(opts.code)}</div>` : ''}
<a class="btn" href="${deepLink}">Volver a Kuota</a>
</div>${opts.ok ? `<script>setTimeout(function(){window.location.href='${deepLink}';},650);</script>` : ''}</body></html>`;
}

/**
 * 1-TAP BACKEND CONNECT · POST /api/v1/agent/whatsapp/quick-connect
 * Vincula el número de WhatsApp del comercio en 1 toque directamente en el backend (sin OpenWA).
 * Si Meta Cloud está activo, envía confirmación real y deja el agente operativo al instante.
 */
agentMetaSignupRouter.post('/whatsapp/quick-connect', agentMsgLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const cfg = await ensureAgentConfig(merchant.id);
  const phone = cleanPhone(req.body?.whatsapp_phone || cfg.whatsapp_phone || merchant.phone);

  if (phone.length !== 9 || !phone.startsWith('9')) {
    return fail(res, 422, 'PHONE_INVALID', 'Ingresa tu número de WhatsApp peruano de 9 dígitos.');
  }

  const other = await db
    .prepare(
      "SELECT merchant_id FROM agent_configs WHERE right(regexp_replace(coalesce(whatsapp_phone, ''), '[^0-9]', '', 'g'), 9) = ? AND merchant_id <> ? AND whatsapp_connected = TRUE LIMIT 1"
    )
    .get(phone, merchant.id);
  if (other) {
    return fail(res, 409, 'WHATSAPP_ALREADY_CONNECTED', 'Este número ya está vinculado a otro comercio en Kuota.');
  }

  const e164 = `+51${phone}`;
  const code = `KQ-${crypto.randomInt(1000, 10000)}`;
  const ts = nowIso();
  const origin = requestOrigin(req);
  const creds = merchantMetaCreds(cfg);
  const metaLive = whatsappCloudEnabled(creds);

  await db
    .prepare(
      `UPDATE agent_configs
       SET active = TRUE,
           paused = FALSE,
           wa_provider = 'META_CLOUD',
           whatsapp_phone = ?,
           whatsapp_connected = TRUE,
           pairing_code = ?,
           updated_at = ?
       WHERE merchant_id = ?`
    )
    .run(e164, code, ts, merchant.id);

  // Si Meta Cloud API está activo en plataforma o comercio, envía mensaje real de bienvenida
  let confirmationSent = false;
  if (metaLive && process.env.NODE_ENV !== 'test') {
    const welcome = `¡Hola ${merchant.business_name || 'comercio'}! Tu Agente Kuota ya quedó vinculado a este WhatsApp (${e164}). Responde «Hola» para confirmar el canal.`;
    const sent = await sendWhatsAppText(e164, welcome, creds, {
      merchantId: String(merchant.id),
      ownCredentials: Boolean(creds)
    }).catch(() => ({ delivered: false, simulated: false, provider: 'META_WHATSAPP' as const }));
    confirmationSent = Boolean(sent.delivered);
  }

  const platformWa = platformPublicWhatsAppE164();
  const verifyMsg = `CONECTAR ${code}`;
  const whatsappVerifyUrl = `https://wa.me/${platformWa}?text=${encodeURIComponent(verifyMsg)}`;
  const embedded = buildMetaOAuthUrl(origin, signOAuthState(String(merchant.id)));

  res.json({
    connected: true,
    provider: 'META_CLOUD',
    mode: creds ? 'MERCHANT_META_CLOUD' : metaLive ? 'PLATFORM_META_CLOUD' : 'DIRECT_LINK',
    whatsapp_phone: e164,
    verification_code: code,
    confirmation_sent: confirmationSent,
    whatsapp_verify_url: whatsappVerifyUrl,
    embedded_signup_ready: embedded.configured,
    embedded_signup_url: embedded.oauthUrl,
    webhook_url: `${origin}/api/v1/agent/webhook/whatsapp`,
    connected_at: ts
  });
});

/** Estado ligero en tiempo real · GET /api/v1/agent/whatsapp/status */
agentMetaSignupRouter.get('/whatsapp/status', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const cfg = await ensureAgentConfig(merchant.id);
  const origin = requestOrigin(req);
  const ownMeta = Boolean(cfg.meta_phone_number_id && cfg.meta_access_token_enc);
  const platformMeta = whatsappCloudEnabled();
  const connected = Boolean(cfg.whatsapp_connected || ownMeta);
  const embedded = buildMetaOAuthUrl(origin, signOAuthState(String(merchant.id)));

  res.json({
    connected,
    provider: 'META_CLOUD',
    mode: ownMeta ? 'MERCHANT_META_CLOUD' : platformMeta ? 'PLATFORM_META_CLOUD' : 'DIRECT_LINK',
    live: ownMeta || platformMeta,
    whatsapp_phone: cfg.meta_display_phone ?? cfg.whatsapp_phone ?? merchant.phone ?? null,
    phone_number_id: cfg.meta_phone_number_id ?? null,
    waba_id: cfg.meta_waba_id ?? null,
    has_own_business_api: ownMeta,
    connected_at: cfg.meta_connected_at ?? cfg.updated_at ?? null,
    embedded_signup_ready: embedded.configured,
    embedded_signup_url: embedded.oauthUrl,
    webhook_url: `${origin}/api/v1/agent/webhook/whatsapp`
  });
});

/** Desconexión limpia · POST /api/v1/agent/whatsapp/disconnect */
agentMetaSignupRouter.post('/whatsapp/disconnect', agentMsgLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  await ensureAgentConfig(merchant.id);
  const ts = nowIso();
  await db
    .prepare(
      `UPDATE agent_configs
       SET whatsapp_connected = FALSE,
           paused = TRUE,
           pairing_code = NULL,
           meta_phone_number_id = NULL,
           meta_waba_id = NULL,
           meta_access_token_enc = NULL,
           meta_display_phone = NULL,
           meta_connected_at = NULL,
           updated_at = ?
       WHERE merchant_id = ?`
    )
    .run(ts, merchant.id);

  res.json({ disconnected: true, connected: false, updated_at: ts });
});

/** Envío de verificación real por Meta WhatsApp Cloud API · POST /api/v1/agent/whatsapp/test */
agentMetaSignupRouter.post(['/whatsapp/test', '/test-whatsapp'], agentMsgLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const cfg = await ensureAgentConfig(merchant.id);
  const target9 = cleanPhone(req.body?.to_phone || cfg.whatsapp_phone || merchant.phone);
  if (target9.length !== 9) {
    return fail(res, 422, 'PHONE_INVALID', 'Configura primero un número de WhatsApp peruano de 9 dígitos.');
  }
  const toE164 = `+51${target9}`;
  const creds = merchantMetaCreds(cfg);
  const text = `Hola ${merchant.business_name || 'comercio'}, tu Agente Kuota está conectado a WhatsApp y listo para responder clientes.`;

  let usedTemplate: string | null = null;
  let result: MessagingResult;
  const metaLive = whatsappCloudEnabled(creds);

  const usage = { merchantId: String(merchant.id), ownCredentials: Boolean(creds) };

  if (metaLive && req.body?.mode !== 'text') {
    const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const recentInbound = (await db
      .prepare(
        `SELECT m.id
         FROM agent_messages m
         JOIN agent_conversations c ON c.id = m.conversation_id
         WHERE c.merchant_id = ? AND c.customer_phone = ? AND m.sender = 'CUSTOMER' AND m.created_at >= ?
         LIMIT 1`
      )
      .get(merchant.id, toE164, sinceIso)) as { id: string } | undefined;

    if (recentInbound) {
      result = await sendWhatsAppText(toE164, text, creds, usage);
    } else {
      usedTemplate = 'hello_world';
      result = await sendWhatsAppTemplate(toE164, 'hello_world', 'en_US', creds, usage);
      if (!result.delivered && result.error_code === 132001) {
        usedTemplate = null;
        result = await sendWhatsAppText(toE164, text, creds, usage);
      }
    }
  } else {
    result = await sendWhatsAppText(toE164, text, creds, usage);
  }

  const note =
    result.delivered && usedTemplate === 'hello_world'
      ? `Enviamos la plantilla oficial hello_world a ${toE164}. Respóndele «Hola» en WhatsApp para activar la conversación.`
      : result.delivered
        ? `Confirmación enviada a ${toE164}.`
        : result.simulated
          ? `Simulación en sandbox (sin credenciales Meta reales) para ${toE164}.`
          : null;

  res.json({
    to: toE164,
    delivered: result.delivered,
    simulated: result.simulated,
    provider: result.provider,
    message_id: result.message_id ?? null,
    used_template: usedTemplate,
    note,
    error: result.error ?? null,
    error_code: result.error_code ?? null,
    whatsapp_url: `https://wa.me/51${target9}?text=${encodeURIComponent(text)}`
  });
});

/** Configuración OAuth Meta Embedded Signup con state firmado (1 clic sin copiar códigos) */
agentMetaSignupRouter.get('/meta/embedded-signup/config', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const origin = requestOrigin(req);
  const state = signOAuthState(String(merchant.id));
  const embedded = buildMetaOAuthUrl(origin, state);

  res.json({
    configured: embedded.configured,
    app_id: embedded.appId,
    config_id: embedded.configId,
    graph_version: embedded.graphVersion,
    redirect_uri: embedded.redirectUri,
    oauth_url: embedded.oauthUrl,
    webhook_url: `${origin}/api/v1/agent/webhook/whatsapp`,
    verify_token_hint: process.env.WHATSAPP_VERIFY_TOKEN
      ? 'Configurado en servidor'
      : config.isProd
        ? 'Pendiente configurar en servidor'
        : 'kuota_wa_verify'
  });
});

/** Callback OAuth automático: intercambia el token en servidor, guarda credenciales y vuelve a la app Kuota. */
agentMetaSignupRouter.get('/meta/embedded-signup/callback', async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 400) : '';
  const stateRaw = typeof req.query.state === 'string' ? req.query.state.trim() : '';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'"
  );

  if (!code) {
    return res.status(400).send(
      renderCallbackHtml({
        ok: false,
        title: 'Conexión cancelada',
        message: 'No se recibió autorización de Meta. Vuelve a Kuota e inténtalo de nuevo.'
      })
    );
  }

  const verifiedState = stateRaw ? verifyOAuthState(stateRaw) : null;
  if (verifiedState) {
    try {
      await ensureAgentConfig(verifiedState.merchantId);
      const exchanged = await exchangeMetaEmbeddedSignupCode({ code });
      if (!exchanged.ok) {
        return res.status(422).send(
          renderCallbackHtml({
            ok: false,
            title: 'No pudimos completar la conexión',
            message: exchanged.error
          })
        );
      }

      const taken = (await db
        .prepare('SELECT merchant_id FROM agent_configs WHERE meta_phone_number_id = ? AND merchant_id <> ? LIMIT 1')
        .get(exchanged.phoneNumberId, verifiedState.merchantId)) as { merchant_id: string } | undefined;
      if (taken) {
        return res.status(409).send(
          renderCallbackHtml({
            ok: false,
            title: 'Número ya vinculado',
            message: 'Este WhatsApp Business ya está conectado a otro comercio en Kuota.'
          })
        );
      }

      const ts = nowIso();
      const encToken = encryptSecret(exchanged.accessToken);
      const cleanDisplay = exchanged.displayPhone ? cleanPhone(exchanged.displayPhone) : null;
      await db
        .prepare(
          `UPDATE agent_configs
           SET active = TRUE,
               paused = FALSE,
               wa_provider = 'META_CLOUD',
               whatsapp_connected = TRUE,
               whatsapp_phone = COALESCE(?, whatsapp_phone),
               meta_phone_number_id = ?,
               meta_waba_id = ?,
               meta_access_token_enc = ?,
               meta_display_phone = ?,
               meta_connected_at = ?,
               updated_at = ?
           WHERE merchant_id = ?`
        )
        .run(
          cleanDisplay && cleanDisplay.length === 9 ? `+51${cleanDisplay}` : null,
          exchanged.phoneNumberId,
          exchanged.wabaId || null,
          encToken,
          exchanged.displayPhone,
          ts,
          ts,
          verifiedState.merchantId
        );

      return res.status(200).send(
        renderCallbackHtml({
          ok: true,
          title: 'WhatsApp conectado',
          phone: exchanged.displayPhone || exchanged.phoneNumberId,
          message: 'Tu Agente Kuota ya está activo en tu WhatsApp Business. Volviendo a la app…'
        })
      );
    } catch {
      return res.status(500).send(
        renderCallbackHtml({
          ok: false,
          title: 'Error al vincular',
          message: 'Ocurrió un problema guardando tu conexión. Inténtalo nuevamente desde Kuota.'
        })
      );
    }
  }

  // Fallback compatible si un flujo externo llamó sin `state`
  return res.status(200).send(
    renderCallbackHtml({
      ok: true,
      title: 'Autorización recibida',
      message: 'Copia este código y pégalo en Kuota → Agente → Conectar WhatsApp:',
      code
    })
  );
});

agentMetaSignupRouter.post('/meta/embedded-signup/exchange', agentMsgLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  await ensureAgentConfig(merchant.id);
  const b = (req.body ?? {}) as Record<string, any>;
  const code = typeof b.code === 'string' ? b.code.trim() : '';
  if (!code) return fail(res, 422, 'OAUTH_CODE_REQUIRED', 'Ingresa el código devuelto por Meta Embedded Signup.');

  const exchanged = await exchangeMetaEmbeddedSignupCode({
    code,
    wabaId: typeof b.waba_id === 'string' ? b.waba_id : undefined,
    phoneNumberId: typeof b.phone_number_id === 'string' ? b.phone_number_id : undefined,
    displayPhone: typeof b.display_phone === 'string' ? b.display_phone : undefined
  });
  if (!exchanged.ok) return fail(res, 422, 'META_EMBEDDED_SIGNUP_FAILED', exchanged.error);

  const taken = (await db
    .prepare('SELECT merchant_id FROM agent_configs WHERE meta_phone_number_id = ? AND merchant_id <> ? LIMIT 1')
    .get(exchanged.phoneNumberId, merchant.id)) as { merchant_id: string } | undefined;
  if (taken) {
    return fail(res, 409, 'META_PHONE_IN_USE', 'Ese número de WhatsApp Business ya está vinculado a otro comercio en Kuota.');
  }

  const ts = nowIso();
  const encToken = encryptSecret(exchanged.accessToken);
  const cleanDisplay = exchanged.displayPhone ? cleanPhone(exchanged.displayPhone) : null;
  await db
    .prepare(
      `UPDATE agent_configs
       SET active = TRUE,
           paused = FALSE,
           wa_provider = 'META_CLOUD',
           whatsapp_connected = TRUE,
           whatsapp_phone = COALESCE(?, whatsapp_phone),
           meta_phone_number_id = ?,
           meta_waba_id = ?,
           meta_access_token_enc = ?,
           meta_display_phone = ?,
           meta_connected_at = ?,
           updated_at = ?
       WHERE merchant_id = ?`
    )
    .run(
      cleanDisplay && cleanDisplay.length === 9 ? `+51${cleanDisplay}` : null,
      exchanged.phoneNumberId,
      exchanged.wabaId || null,
      encToken,
      exchanged.displayPhone,
      ts,
      ts,
      merchant.id
    );

  res.json({
    connected: true,
    mode: 'MERCHANT_META_CLOUD',
    phone_number_id: exchanged.phoneNumberId,
    waba_id: exchanged.wabaId || null,
    display_phone: exchanged.displayPhone,
    webhook_subscribed: exchanged.webhookSubscribed,
    webhook_url: `${requestOrigin(req)}/api/v1/agent/webhook/whatsapp`
  });
});
