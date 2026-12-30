// Helpers compartidos de mensajería y configuración del Agente WhatsApp (Meta WhatsApp Cloud API oficial).
import type { Request } from 'express';
import { db } from '../db/database.js';
import { decryptSecret } from '../security/crypto.js';
import { agentPlanOf } from '../security/pricing.js';
import { requestOrigin as safeRequestOrigin } from '../routes/store.routes.js';
import {
  sendWhatsAppImage,
  sendWhatsAppInteractiveButtons,
  sendWhatsAppText,
  type MessagingResult,
  type MetaCloudCredentials,
  type WhatsAppReplyButton
} from '../integrations/messaging.js';

export const cleanPhone = (v: unknown) => String(v ?? '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function requestOrigin(req: Request): string {
  return safeRequestOrigin(req);
}

export function merchantMetaCreds(cfg: Record<string, any> | undefined): MetaCloudCredentials | undefined {
  if (!cfg?.meta_phone_number_id || !cfg?.meta_access_token_enc) return undefined;
  const tok = decryptSecret(String(cfg.meta_access_token_enc));
  if (!tok) return undefined;
  return { phoneNumberId: String(cfg.meta_phone_number_id), accessToken: tok };
}

/** Envía un texto WhatsApp vía Meta WhatsApp Cloud API (prefiere credenciales del comercio; si no, plataforma con tope por comercio). */
export async function sendMerchantWhatsAppText(
  cfg: Record<string, any> | undefined,
  toPhone: string,
  text: string
): Promise<MessagingResult> {
  const creds = merchantMetaCreds(cfg);
  return sendWhatsAppText(toPhone, text, creds, {
    merchantId: cfg?.merchant_id ? String(cfg.merchant_id) : null,
    ownCredentials: Boolean(creds)
  });
}

/** Envía botones interactivos nativos vía Meta WhatsApp Cloud API. */
export async function sendMerchantWhatsAppInteractive(
  cfg: Record<string, any> | undefined,
  toPhone: string,
  body: string,
  buttons: WhatsAppReplyButton[],
  footer?: string
): Promise<MessagingResult> {
  const creds = merchantMetaCreds(cfg);
  return sendWhatsAppInteractiveButtons(toPhone, body, buttons, footer, creds, {
    merchantId: cfg?.merchant_id ? String(cfg.merchant_id) : null,
    ownCredentials: Boolean(creds)
  });
}

/** Envía una imagen de producto con pie de foto vía Meta WhatsApp Cloud API. */
export async function sendMerchantWhatsAppImage(
  cfg: Record<string, any> | undefined,
  toPhone: string,
  imageUrl: string,
  caption: string
): Promise<MessagingResult> {
  const creds = merchantMetaCreds(cfg);
  return sendWhatsAppImage(toPhone, imageUrl, caption, creds, {
    merchantId: cfg?.merchant_id ? String(cfg.merchant_id) : null,
    ownCredentials: Boolean(creds)
  });
}

export async function ensureAgentConfig(merchantId: string) {
  let cfg = (await db.prepare('SELECT * FROM agent_configs WHERE merchant_id = ?').get(merchantId)) as Record<string, any> | undefined;
  if (!cfg) {
    const sub = (await db
      .prepare("SELECT plan_code FROM merchant_subscriptions WHERE merchant_id = ? AND product_code = 'SALES_AGENT' AND status = 'ACTIVE' ORDER BY started_at DESC LIMIT 1")
      .get(merchantId)) as { plan_code: string } | undefined;
    const plan = agentPlanOf(sub?.plan_code);
    await db
      .prepare(
        `INSERT INTO agent_configs (merchant_id, active, paused, wa_provider, plan_code, monthly_conversation_limit)
         VALUES (?, ?, FALSE, 'META_CLOUD', ?, ?) ON CONFLICT (merchant_id) DO NOTHING`
      )
      .run(merchantId, !!sub, plan.id, plan.monthly_conversations);
    cfg = (await db.prepare('SELECT * FROM agent_configs WHERE merchant_id = ?').get(merchantId)) as Record<string, any>;
  }
  return cfg;
}
