// Cliente API tipado para Kuota App v2 (Comercio unificado, Agente WhatsApp, Boletas automáticas y Comprador).
import { API_BASE, apiRequest, getAppVersionCode, getMerchantId, getMerchantToken } from './client';
import { deviceId } from './payments';
import { vaultGet, vaultSet } from '../services/secureVault';

// ── Credenciales de Comprador ("Quiero comprar" · U1–U8) ─────────────────────
const BUYER_ID_KEY = 'kuota.buyer_id';
const BUYER_TOKEN_KEY = 'kuota.buyer_token';
let memBuyerId: string | null = null;

export function getBuyerId(): string | null {
  try {
    return localStorage.getItem(BUYER_ID_KEY) ?? memBuyerId;
  } catch {
    return memBuyerId;
  }
}

export function getBuyerToken(): string | null {
  return vaultGet(BUYER_TOKEN_KEY);
}

export function setBuyerSession(id: string | null, token: string | null) {
  memBuyerId = id;
  vaultSet(BUYER_TOKEN_KEY, id ? token : null);
  try {
    if (id) localStorage.setItem(BUYER_ID_KEY, id);
    else localStorage.removeItem(BUYER_ID_KEY);
  } catch {
    /* sin almacenamiento */
  }
}

function buyerRequest<T = any>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const bid = getBuyerId();
  const btok = getBuyerToken();
  return apiRequest<T>(endpoint, {
    ...options,
    headers: {
      ...(bid ? { 'X-Buyer-Id': bid } : {}),
      ...(btok ? { 'X-Buyer-Token': btok } : {}),
      ...(options.headers || {})
    }
  });
}

// ── Tipos v2 ─────────────────────────────────────────────────────────────────
export interface V2HomeData {
  greeting_prefix: string;
  greeting_name: string;
  business_name: string;
  avatar_url: string | null;
  is_formal: boolean;
  ruc: string | null;
  ruc_masked: string | null;
  ruc_review_status: string | null;
  pos_active: boolean;
  agent_active: boolean;
  store_active?: boolean;
  store_slug?: string | null;
  cashback_balance_cents?: number;
  is_network_supplier?: boolean;
  today_sales: {
    total_cents: number;
    count: number;
    by_channel: { yape_plin_cents: number; pos_cents: number; agent_cents: number };
    pending_48h_cents: number;
  };
  products_summary: { active_count: number; available_count: number; upcoming_count: number };
  recent_sales: Array<{
    id: string;
    source: string;
    channel_type: string;
    amount_cents: number;
    concept: string | null;
    payer_name: string | null;
    status: string;
    boleta_number: string | null;
    verified: number;
    occurred_at: string;
  }>;
  workshop: {
    id: string;
    title: string;
    speaker: string;
    channel: string;
    seats_note: string;
    starts_at: string;
    free_for_clients: boolean;
  };
  unread_notifications: number;
}

export interface V2ProductItem {
  code: 'VALIDATOR' | 'KUOTA_POS' | 'SALES_AGENT' | 'AGENTIC_STORE' | 'BNPL_DAILY' | 'LEVEL_CREDIT';
  name: string;
  tagline: string;
  phase: number;
  status: 'ACTIVE' | 'AVAILABLE' | 'REQUIRES_RUC' | 'UPCOMING';
  chip: string;
  action: 'CONFIGURE' | 'ACTIVATE' | 'FORMALIZE' | 'NOTIFY';
  audience: string;
  pricing_summary: string;
  requirements: string;
  bullets: string[];
  active_plan?: string | null;
  early_adopter_promo?: { active: boolean; code: string; badge: string; label: string; subscription_price_cents: number; ends_at: string };
  plans?: Array<Record<string, any>>;
  interest_saved: boolean;
}

export interface AgentOverview {
  active: boolean;
  paused: boolean;
  status: 'INACTIVE' | 'ONLINE' | 'PAUSED';
  is_formal: boolean;
  sandbox?: boolean;
  active_provider?: 'OPENWA' | 'META_WHATSAPP' | 'SANDBOX';
  plan: {
    code: string;
    name: string;
    monthly_limit: number;
    used_this_month: number;
    limit_reached: boolean;
  };
  openwa?: {
    gateway_configured: boolean;
    platform_gateway_configured: boolean;
    has_custom_gateway: boolean;
    custom_base_url: string | null;
    session_id: string | null;
    session_name: string | null;
    status: string;
    live: boolean;
    phone: string | null;
    push_name: string | null;
    connected_at: string | null;
    webhook_url: string;
  };
  meta_cloud?: {
    mode: 'MERCHANT_META_CLOUD' | 'PLATFORM_META_CLOUD' | 'SANDBOX';
    live: boolean;
    phone_number_id: string | null;
    waba_id: string | null;
    display_phone: string | null;
    connected_at: string | null;
    has_custom_token: boolean;
    webhook_url: string;
    verify_token_hint: string;
    webhook_secret_configured?: boolean;
  };
  config: {
    whatsapp_phone: string | null;
    whatsapp_connected: boolean;
    pairing_code: string | null;
    qr_payload?: string | null;
    agent_name: string;
    tone: 'CERCANO' | 'PROFESIONAL' | 'DIRECTO';
    schedule_text: string;
    accept_yape_plin: boolean;
    accept_kuota_payments: boolean;
    yape_qr_label: string;
    auto_send_photos?: boolean;
    business_instructions?: string;
    human_takeover_cooldown_min?: number;
  };
  ai_brain?: {
    enabled: boolean;
    provider: 'AUTO' | 'GEMINI' | 'OPENAI' | 'LOCAL';
    active_engine: 'GEMINI' | 'OPENAI' | 'SMART_LOCAL';
    model: string | null;
    has_merchant_key: boolean;
    platform_gemini_ready: boolean;
    platform_openai_ready: boolean;
  };
  schedule?: {
    enabled: boolean;
    hours: {
      timezone: string;
      days: number[];
      start: string;
      end: string;
    };
    after_hours_mode: 'AUTO_REPLY' | 'AWAY_MESSAGE' | 'SILENT';
    after_hours_message: string;
    now_eval?: {
      isOpen: boolean;
      day: number;
      hhmm: string;
      mode: 'AUTO_REPLY' | 'AWAY_MESSAGE' | 'SILENT';
      awayMessage: string;
    };
  };
  contact_filter?: {
    mode: 'COMMERCIAL_ONLY' | 'ALL_EXCEPT_EXCLUDED' | 'ALLOWLIST_ONLY';
    excluded_phones: string[];
    allowed_phones: string[];
    commercial_keywords: string[];
  };
  metrics: {
    conversations_today: number;
    sales_closed: number;
    payments_confirmed_count: number;
    payments_confirmed_cents: number;
    payments_pending_count: number;
    payments_pending_cents: number;
    needs_help_count: number;
    catalog_items: number;
  };
}

export interface BuyerProfile {
  id: string;
  phone: string;
  full_name: string;
  email: string | null;
  avatar_url?: string | null;
  whatsapp_authorized: boolean;
  status: 'WAITLIST' | 'ACTIVE' | 'CLOSED';
  preferences: {
    categories: string[];
    brands_or_tastes: string;
    restrictions: string;
    frequency: string;
  };
  wallet?: {
    balance_cents: number;
    total_recharged_cents: number;
    total_spent_cents: number;
    model: string;
    withdrawable: boolean;
  };
  agent_settings?: {
    active: boolean;
    max_per_order_cents: number;
    require_confirmation_over_cents: number;
    allowed_categories: string[];
  };
  cards: {
    balance: { locked: boolean; active?: boolean; balance_cents?: number; label: string; model: string };
    shopping_agent: { locked: boolean; active?: boolean; label: string };
    preferences: { locked: boolean; active: boolean };
  };
  created_at: string;
}

export interface DailyCloseSettings {
  enabled: boolean;
  close_hour: number;
  send_whatsapp: boolean;
  last_sent_date: string | null;
}

export interface DailyCloseReport {
  date: string;
  business_name: string;
  total_cents: number;
  expenses_cents?: number;
  expenses_count?: number;
  net_profit_cents?: number;
  count: number;
  avg_ticket_cents: number;
  yesterday_cents: number;
  delta_pct: number | null;
  pending_48h_cents: number;
  is_formal: boolean;
  channels: {
    yape: { cents: number; count: number };
    plin: { cents: number; count: number };
    pos: { cents: number; count: number };
    agent: { cents: number; count: number };
    store: { cents: number; count: number };
    bank: { cents: number; count: number };
  };
  top_concept: { label: string; count: number; cents: number } | null;
  whatsapp_text: string;
  whatsapp_url: string;
  settings: DailyCloseSettings;
}

export interface SalesInsightsResponse {
  days: Array<{ date: string; label: string; total_cents: number; count: number; is_today: boolean }>;
  week_total_cents: number;
  week_count: number;
  best_day: { date: string; label: string; total_cents: number; count: number; is_today: boolean } | null;
  top_customers: Array<{ name: string; visits: number; total_cents: number; last_paid_at: string; favorite_channel: string }>;
}

export const v2Api = {
  getHealth: () => apiRequest<{ status: string; version?: string; sandbox?: boolean }>('/health'),

  // A4 · OTP
  sendOtp: (phone: string, purpose: string = 'REGISTER', channel: 'WHATSAPP' | 'SMS' = 'WHATSAPP') =>
    apiRequest<{ otp_id: string; phone_masked: string; channel: string; expires_at: string; dev_code?: string }>('/onboarding/otp/send', {
      method: 'POST',
      body: JSON.stringify({ phone, purpose, channel })
    }),
  verifyOtp: (otp_id: string, code: string) =>
    apiRequest<{ verified: boolean; phone: string; otp_id: string }>('/onboarding/otp/verify', {
      method: 'POST',
      body: JSON.stringify({ otp_id, code })
    }),
  saveMerchantLocation: (sessionId: string, data: { address: string; zone?: string; district?: string; lat?: number; lng?: number }) =>
    apiRequest(`/onboarding/sessions/${sessionId}/merchant-location`, {
      method: 'PUT',
      body: JSON.stringify(data)
    }),

  // I1 · Inicio v2 & M1–M3 Mis productos
  getV2Home: () => apiRequest<V2HomeData>('/merchants/me/v2/home'),
  getV2Products: () => apiRequest<{ is_formal: boolean; products: V2ProductItem[] }>('/merchants/me/v2/products'),
  saveProductInterest: (code: string) =>
    apiRequest<{ product_code: string; interest_saved: boolean; message: string }>(`/merchants/me/v2/products/${encodeURIComponent(code)}/interest`, {
      method: 'POST'
    }),
  getSubscriptions: () => apiRequest<{ billing_mode: string; data: any[] }>('/merchants/me/v2/subscriptions'),
  activateSubscription: (data: { product_code: 'KUOTA_POS' | 'SALES_AGENT'; plan_code: string; billing_cycle: 'MONTHLY' | 'ANNUAL'; payment_method?: 'CARD' | 'YAPE_PLIN' }) =>
    apiRequest('/merchants/me/v2/subscriptions', { method: 'POST', body: JSON.stringify(data) }),
  cancelSubscription: (id: string) =>
    apiRequest(`/merchants/me/v2/subscriptions/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),

  // V1, V2, V5, V7, L1 · Ventas, Catálogo, Boletas, Liquidaciones & Ingesta Validador
  ingestSales: (events: Array<{
    client_id: string;
    app_package: string;
    amount_cents: number;
    channel?: 'YAPE' | 'PLIN' | 'BANK';
    payer_name?: string;
    operation_ref?: string;
    title?: string;
    raw_text?: string;
    device_timestamp: number;
  }>) =>
    apiRequest<{ processed: number; results: Array<{ client_id: string; sale_id: string | null; status: string; reconciled_agent_payment_id?: string | null }> }>(
      '/merchants/me/sales/ingest',
      { method: 'POST', body: JSON.stringify({ events }) }
    ),
  getSalesSummaryV2: (period: 'today' | 'week' | 'month' | 'all' = 'month') =>
    apiRequest(`/merchants/me/sales/summary?period=${period}`),
  getSalesListV2: (params: { channel?: string; status?: string; channel_type?: string; period?: 'today' | 'week' | 'month' | 'all'; q?: string }) => {
    const sp = new URLSearchParams();
    if (params.channel && params.channel !== 'ALL') sp.set('channel', params.channel);
    if (params.status && params.status !== 'ALL') sp.set('status', params.status);
    if (params.channel_type && params.channel_type !== 'ALL') sp.set('channel_type', params.channel_type);
    if (params.period && params.period !== 'all') sp.set('period', params.period);
    if (params.q) sp.set('q', params.q);
    return apiRequest<any[]>(`/merchants/me/sales?${sp.toString()}`);
  },
  getSaleDetail: (id: string) => apiRequest(`/merchants/me/sales/${encodeURIComponent(id)}`),
  updateProduct: (id: string, data: { name?: string; price_cents?: number; barcode?: string | null; stock?: number | null }) =>
    apiRequest(`/merchants/me/products/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteProduct: (id: string) =>
    apiRequest(`/merchants/me/products/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getBoletas: () => apiRequest<{ ruc_required: boolean; series?: string; items: any[] }>('/merchants/me/boletas'),
  fetchBoletaHtml: async (id: string): Promise<string> => {
    const mid = getMerchantId();
    const tok = getMerchantToken();
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(`${API_BASE}/merchants/me/boletas/${encodeURIComponent(id)}/pdf`, {
        signal: controller.signal,
        headers: {
          'X-App-Version-Code': String(getAppVersionCode()),
          ...(mid ? { 'X-Merchant-Id': mid } : {}),
          ...(tok ? { 'X-Merchant-Token': tok } : {}),
          'X-Device-Id': deviceId()
        }
      });
      if (!res.ok) throw new Error('No pudimos cargar el comprobante.');
      return await res.text();
    } catch (err: any) {
      if (err?.name === 'AbortError') throw new Error('Tiempo agotado al cargar el comprobante.');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  },
  resendBoleta: (id: string) =>
    apiRequest<{ sent: boolean; number: string; whatsapp_url: string; delivery_provider?: string }>(`/merchants/me/boletas/${encodeURIComponent(id)}/resend`, { method: 'POST' }),
  getSettlements: () => apiRequest<{ ruc_required: boolean; destination_account: string | null; pending_48h_cents: number; items: any[] }>('/merchants/me/settlements'),
  exportSettlementsCsv: () =>
    apiRequest<{ filename: string; count: number; total_net_cents: number; csv: string }>('/merchants/me/settlements/export'),
  getKuotaInvoices: () => apiRequest<{ items: any[] }>('/merchants/me/kuota-invoices'),

  // F1–F6 · Formalización & P1–P11 Cuenta
  formalize: (data: { ruc: string; legal_rep_dni?: string; fiscal_address?: string; bank?: string; account_type?: string; cci?: string; pin?: string }) =>
    apiRequest('/merchants/me/formalize', { method: 'POST', body: JSON.stringify(data) }),
  getAccountProfile: () => apiRequest('/merchants/me/account-profile'),
  updateBusiness: (data: { business_name?: string; category?: string; zone?: string; address?: string; district?: string }) =>
    apiRequest('/merchants/me/business', { method: 'PUT', body: JSON.stringify(data) }),
  updateBilling: (data: { billing_series: string; billing_email?: string; billing_enabled: boolean }) =>
    apiRequest('/merchants/me/billing', { method: 'PUT', body: JSON.stringify(data) }),
  updateSettlementAccount: (data: { bank: string; account_type: string; cci: string; pin: string }) =>
    apiRequest<{ pending?: boolean; effective_at?: string; message?: string; bank: string; account_type: string; account_masked: string }>('/merchants/me/settlement-account', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  cancelPendingSettlement: () =>
    apiRequest<{ cancelled: boolean }>('/merchants/me/settlement-account/pending', { method: 'DELETE' }),
  getNotificationsInbox: () => apiRequest<{ unread_count: number; items: any[] }>('/merchants/me/notifications/inbox'),
  markInboxRead: (id: string) => apiRequest(`/merchants/me/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' }),
  saveNotificationChannels: (prefs: {
    push_enabled: boolean;
    workshop_reminder: boolean;
    channels?: { validated_payments?: boolean; pos?: boolean; agent?: boolean; settlements?: boolean; product_news?: boolean };
  }) => apiRequest('/merchants/me/notifications/preferences', { method: 'PUT', body: JSON.stringify(prefs) }),
  requestAccountDeletion: (reason: string) =>
    apiRequest<{ request_id: string; status: string; retention_note: string }>('/merchants/me/account/delete', {
      method: 'POST',
      body: JSON.stringify({ reason })
    }),

  // G1–G6, G8–G9 · Agente de venta por WhatsApp
  getAgentOverview: () => apiRequest<AgentOverview>('/agent/overview'),
  connectAgentWhatsApp: (whatsapp_phone: string) =>
    apiRequest<{ connected: boolean; whatsapp_phone: string; pairing_code: string; qr_payload: string; webhook_url?: string }>('/agent/connect', {
      method: 'POST',
      body: JSON.stringify({ whatsapp_phone })
    }),
  saveAgentMetaCloud: (data: { phone_number_id?: string; waba_id?: string; access_token?: string; display_phone?: string; disconnect?: boolean }) =>
    apiRequest<{ connected?: boolean; disconnected?: boolean; mode: string; verified_name?: string | null; webhook_url?: string }>('/agent/meta-cloud', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  connectOpenWa: (data?: {
    phone_number?: string;
    custom_base_url?: string;
    custom_api_key?: string;
    request_pairing_code?: boolean;
  }) =>
    apiRequest<{
      connected: boolean;
      gateway_source: 'PLATFORM' | 'MERCHANT';
      session_id: string;
      session_name: string;
      status: string;
      qr_code: string | null;
      pairing_code: string | null;
      formatted_pairing_code: string | null;
      phone: string | null;
      push_name: string | null;
      webhook_registered: boolean;
      webhook_url: string;
    }>('/agent/openwa/connect', {
      method: 'POST',
      body: JSON.stringify(data ?? {})
    }),
  getOpenWaStatus: () =>
    apiRequest<{
      gateway_configured: boolean;
      session_id: string | null;
      status: string;
      connected: boolean;
      qr_code: string | null;
      phone: string | null;
      push_name: string | null;
      last_error: string | null;
    }>('/agent/openwa/status'),
  requestOpenWaPairingCode: (data: {
    phone_number: string;
    custom_base_url?: string;
    custom_api_key?: string;
  }) =>
    apiRequest<{
      already_connected: boolean;
      session_id: string;
      status: string;
      phone: string;
      pairing_code: string | null;
      formatted_code: string | null;
    }>('/agent/openwa/pairing-code', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  disconnectOpenWa: (clear_custom = false) =>
    apiRequest<{ disconnected: boolean; status: string }>('/agent/openwa/disconnect', {
      method: 'POST',
      body: JSON.stringify({ clear_custom })
    }),
  testAgentWhatsApp: (to_phone?: string) =>
    apiRequest<{
      to: string;
      delivered: boolean;
      provider: string;
      message_id: string | null;
      used_template?: string | null;
      note?: string | null;
      error: string | null;
      error_code?: number | null;
      whatsapp_url: string;
    }>('/agent/whatsapp/test', {
      method: 'POST',
      body: JSON.stringify({ to_phone })
    }),
  simulateAgentInbound: (data: { customer_name: string; customer_phone: string; text: string }) =>
    apiRequest<{ sandbox: boolean; result: Record<string, any> }>('/agent/webhook/whatsapp/simulate', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  getMetaEmbeddedSignupConfig: () =>
    apiRequest<{
      configured: boolean;
      app_id: string | null;
      config_id: string | null;
      graph_version: string;
      redirect_uri: string;
      oauth_url: string | null;
      webhook_url: string;
      verify_token_hint: string;
    }>('/agent/meta/embedded-signup/config'),
  exchangeMetaEmbeddedSignup: (data: { code: string; waba_id?: string; phone_number_id?: string; display_phone?: string }) =>
    apiRequest<{
      connected: boolean;
      mode: string;
      phone_number_id: string;
      waba_id: string | null;
      display_phone: string | null;
      webhook_subscribed: boolean;
      webhook_url: string;
    }>('/agent/meta/embedded-signup/exchange', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  updateAgentConfig: (data: {
    agent_name?: string;
    tone?: 'CERCANO' | 'PROFESIONAL' | 'DIRECTO';
    schedule_text?: string;
    accept_yape_plin?: boolean;
    accept_kuota_payments?: boolean;
    yape_qr_label?: string;
    paused?: boolean;
    disconnect_whatsapp?: boolean;
    ai_enabled?: boolean;
    ai_provider?: 'AUTO' | 'GEMINI' | 'OPENAI' | 'LOCAL';
    ai_model?: string | null;
    ai_api_key?: string;
    clear_ai_api_key?: boolean;
    business_instructions?: string;
    auto_send_photos?: boolean;
    business_hours_enabled?: boolean;
    business_hours?: { timezone?: string; days: number[]; start: string; end: string };
    after_hours_mode?: 'AUTO_REPLY' | 'AWAY_MESSAGE' | 'SILENT';
    after_hours_message?: string;
    contact_filter_mode?: 'COMMERCIAL_ONLY' | 'ALL_EXCEPT_EXCLUDED' | 'ALLOWLIST_ONLY';
    excluded_phones?: string[];
    allowed_phones?: string[];
    commercial_keywords?: string[];
    human_takeover_cooldown_min?: number;
  }) => apiRequest('/agent/config', { method: 'PUT', body: JSON.stringify(data) }),
  testAgentBrain: (data: {
    text: string;
    customer_phone?: string;
    customer_name?: string;
    simulate_after_hours?: boolean;
  }) =>
    apiRequest<{
      would_reply: boolean;
      reason: string;
      engine: string;
      intent: string;
      matched_product?: string | null;
      qty?: number;
      would_create_order?: boolean;
      reply: string | null;
      note?: string;
      buttons?: Array<{ id: string; title: string }>;
    }>('/agent/brain/test', { method: 'POST', body: JSON.stringify(data) }),
  getAgentConversations: (status?: string) =>
    apiRequest<{ data: any[] }>(`/agent/conversations${status && status !== 'ALL' ? `?status=${status}` : ''}`),
  getAgentConversation: (id: string) =>
    apiRequest<{
      conversation: any;
      messages: any[];
      payment_request: any | null;
      whatsapp_chat_url?: string | null;
      meta_cloud_live?: boolean;
    }>(`/agent/conversations/${encodeURIComponent(id)}`),
  toggleAgentTakeover: (id: string, taken: boolean) =>
    apiRequest(`/agent/conversations/${encodeURIComponent(id)}/takeover`, { method: 'POST', body: JSON.stringify({ taken }) }),
  sendAgentMessage: (id: string, body: string) =>
    apiRequest<{
      message: any;
      delivered: boolean;
      delivery_provider: string;
      delivery_error?: string | null;
      wamid?: string | null;
      whatsapp_url?: string | null;
    }>(`/agent/conversations/${encodeURIComponent(id)}/messages`, { method: 'POST', body: JSON.stringify({ body, sender: 'OWNER' }) }),
  getAgentPayments: (status?: string) =>
    apiRequest<{ data: any[] }>(`/agent/payments${status && status !== 'ALL' ? `?status=${status}` : ''}`),
  cancelAgentPayment: (id: string) =>
    apiRequest(`/agent/payments/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  sendAgentCharge: (data: {
    customer_name: string;
    customer_phone: string;
    amount_cents: number;
    concept: string;
    method: 'YAPE_PLIN_QR' | 'KUOTA_PAYMENTS';
    payment_link_id?: string;
    payment_url?: string;
    payment_code?: string;
  }) => apiRequest('/agent/charge', { method: 'POST', body: JSON.stringify(data) }),

  // U1–U8 · Comprador ("Quiero comprar" Kuota Commerce · 360 Pay Modo A)
  registerBuyer: (data: {
    phone: string;
    full_name: string;
    email?: string;
    pin: string;
    whatsapp_authorized: boolean;
    preferences: { categories: string[]; brands_or_tastes: string; restrictions: string; frequency: string };
    budget?: { monthly_cents: number; per_order_max_cents: number; daily_cents?: number | null };
  }) =>
    apiRequest<{ buyer_id: string; buyer_token: string; buyer: BuyerProfile }>('/buyer/register', {
      method: 'POST',
      body: JSON.stringify({ ...data, device_id: deviceId() })
    }).then((res) => {
      setBuyerSession(res.buyer_id, res.buyer_token);
      return res;
    }),
  getBuyerMe: () => buyerRequest<BuyerProfile>('/buyer/me'),
  updateBuyerPreferences: (prefs: { categories: string[]; brands_or_tastes: string; restrictions: string; frequency: string }) =>
    buyerRequest<BuyerProfile>('/buyer/preferences', { method: 'PUT', body: JSON.stringify(prefs) }),
  updateBuyerProfile: (data: { full_name?: string; email?: string; whatsapp_authorized?: boolean }) =>
    buyerRequest<BuyerProfile>('/buyer/profile', { method: 'PUT', body: JSON.stringify(data) }),
  setBuyerAvatar: (data_url: string) =>
    buyerRequest<{ avatar_url: string }>('/buyer/avatar', { method: 'PUT', body: JSON.stringify({ data_url }) }),
  removeBuyerAvatar: () =>
    buyerRequest<{ avatar_url: null }>('/buyer/avatar', { method: 'DELETE' }),
  logoutBuyer: () => buyerRequest('/buyer/logout', { method: 'POST' }).finally(() => setBuyerSession(null, null)),
  deleteBuyerAccount: (reason: string) =>
    buyerRequest<{ request_id: string; status: string; message: string }>('/buyer/account/delete', {
      method: 'POST',
      body: JSON.stringify({ reason })
    }).finally(() => setBuyerSession(null, null)),
  changeBuyerPin: (current_pin: string, new_pin: string) =>
    buyerRequest<{ changed: boolean; buyer_token?: string }>('/buyer/pin/change', {
      method: 'POST',
      body: JSON.stringify({ current_pin, new_pin })
    }).then((res) => {
      if (res?.buyer_token && getBuyerId()) {
        setBuyerSession(getBuyerId(), res.buyer_token);
      }
      return res;
    }),
  getBuyerDevices: () =>
    buyerRequest<{ data: Array<{ id: string; device_id: string; device_label: string; last_ip?: string | null; last_seen_at: string; revoked_at?: string | null }> }>(
      '/buyer/devices'
    ),
  revokeBuyerDevice: (id: string) =>
    buyerRequest<{ revoked: boolean }>(`/buyer/devices/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),

  // v2.1 · Exportación CSV (APK-015), Equipo Pro (APK-025), Telemetría Validador (APK-006), FAQ (APK-066) y Recuperación OTP (APK-056)
  exportSalesReport: (period: 'today' | 'week' | 'month' | 'all' = 'month') =>
    apiRequest<{
      period: string;
      filename: string;
      totals: { count: number; total_cents: number; avg_ticket_cents: number };
      whatsapp_summary: string;
      csv: string;
    }>(`/merchants/me/sales/export?period=${period}`),
  getTeam: () =>
    apiRequest<{
      plan: string;
      max_users: number;
      can_invite: boolean;
      members: Array<{ id: string; full_name: string; phone: string; role: string; status: string; created_at: string }>;
    }>('/merchants/me/team'),
  addTeamMember: (data: { full_name: string; phone: string; role: 'ADMIN' | 'CASHIER' | 'VIEWER' }) =>
    apiRequest('/merchants/me/team', { method: 'POST', body: JSON.stringify(data) }),
  removeTeamMember: (id: string) =>
    apiRequest(`/merchants/me/team/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  reportListenerTelemetry: (data: { received_count: number; parsed_count: number; failed_count: number; device_id?: string; app_packages?: Record<string, number> }) =>
    apiRequest<{ id: string; parse_rate_pct: number; fragility_alert: boolean }>('/merchants/me/listener/telemetry', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  getListenerTelemetry: () =>
    apiRequest<{ received_count: number; parsed_count: number; failed_count: number; parse_rate_pct: number; fragility_alert: boolean }>(
      '/merchants/me/listener/telemetry'
    ),
  getFaq: () =>
    apiRequest<{ version: string; items: Array<{ id: string; category: string; question: string; answer: string }> }>('/faq'),
  startOtpPinRecovery: (phone: string) =>
    apiRequest<{ otp_id: string; phone_masked: string; expires_at: string; dev_code?: string }>('/auth/pin/recover/otp/start', {
      method: 'POST',
      body: JSON.stringify({ phone })
    }),
  completeOtpPinRecovery: (data: { otp_id: string; code: string; new_pin: string; device_id: string; device_label?: string }) =>
    apiRequest<any>('/auth/pin/recover/otp/complete', {
      method: 'POST',
      body: JSON.stringify(data)
    }),

  // v3.6 · Cierre de caja diario automático + Registro de push tokens (FCM)
  getDailyClose: (date?: string) =>
    apiRequest<DailyCloseReport>(date ? `/merchants/me/daily-close?date=${encodeURIComponent(date)}` : '/merchants/me/daily-close'),
  saveDailyCloseSettings: (data: { enabled?: boolean; close_hour?: number; send_whatsapp?: boolean }) =>
    apiRequest<{ settings: DailyCloseSettings }>('/merchants/me/daily-close/settings', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  sendDailyCloseNow: (date?: string) =>
    apiRequest<{ sent: boolean; notification_id: string; whatsapp_delivered: boolean; report: DailyCloseReport }>(
      '/merchants/me/daily-close/send',
      { method: 'POST', body: JSON.stringify(date ? { date } : {}) }
    ),
  registerPushToken: (token: string, platform: 'android' | 'ios' | 'web' = 'android') =>
    apiRequest<{ registered: boolean; fcm_configured: boolean }>('/merchants/me/devices/push-token', {
      method: 'POST',
      body: JSON.stringify({ token, platform })
    }),
  getPushStatus: () =>
    apiRequest<{ fcm_configured: boolean; active_devices: number; devices: Array<{ device_id: string; platform: string; updated_at: string }> }>(
      '/merchants/me/devices/push-status'
    ),
  getSalesInsights: (days = 7) =>
    apiRequest<SalesInsightsResponse>(`/merchants/me/sales/insights?days=${days}`),
  // v3.8 · Caja en Vivo multi-celular para cajeros
  getCashierLink: () =>
    apiRequest<{ link: CashierLinkPayload | null }>('/merchants/me/cashier-link'),
  createCashierLink: (label?: string) =>
    apiRequest<{ link: CashierLinkPayload }>('/merchants/me/cashier-link', {
      method: 'POST',
      body: JSON.stringify(label ? { label } : {})
    }),
  revokeCashierLink: () =>
    apiRequest<{ revoked: boolean }>('/merchants/me/cashier-link', { method: 'DELETE' }),
  // v3.9 · Cuaderno de Fiado (cuentas por cobrar) y Gastos diarios
  getReceivables: (status: 'open' | 'paid' | 'all' = 'open') =>
    apiRequest<ReceivablesResponse>(`/merchants/me/receivables?status=${status}`),
  createReceivable: (data: {
    customer_name: string;
    customer_phone?: string;
    concept?: string;
    total_cents: number;
    due_date?: string;
  }) =>
    apiRequest<{ receivable: ReceivableItem }>('/merchants/me/receivables', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  payReceivable: (id: string, data: { amount_cents?: number; channel?: 'YAPE' | 'PLIN' | 'CASH' | 'BANK'; note?: string }) =>
    apiRequest<{ payment_id: string; sale_id: string; applied_cents: number; remaining_cents: number; status: string }>(
      `/merchants/me/receivables/${encodeURIComponent(id)}/payments`,
      { method: 'POST', body: JSON.stringify(data) }
    ),
  remindReceivable: (id: string) =>
    apiRequest<{ delivered: boolean; reminded_at: string; whatsapp_text: string; whatsapp_url: string }>(
      `/merchants/me/receivables/${encodeURIComponent(id)}/remind`,
      { method: 'POST' }
    ),
  cancelReceivable: (id: string) =>
    apiRequest<{ cancelled: boolean }>(`/merchants/me/receivables/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getExpenses: (period: 'today' | 'week' | 'month' = 'today', date?: string) =>
    apiRequest<ExpensesResponse>(
      `/merchants/me/expenses?period=${period}${date ? `&date=${encodeURIComponent(date)}` : ''}`
    ),
  createExpense: (data: {
    category: 'MERCADERIA' | 'PROVEEDOR' | 'SERVICIOS' | 'PERSONAL' | 'ALQUILER' | 'OTROS';
    description: string;
    amount_cents: number;
    channel?: 'CASH' | 'YAPE' | 'PLIN' | 'BANK';
  }) =>
    apiRequest<{ expense: ExpenseItem }>('/merchants/me/expenses', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  deleteExpense: (id: string) =>
    apiRequest<{ deleted: boolean }>(`/merchants/me/expenses/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // v4.0 · Metas de venta + Stock bajo, Directorio CRM, Contabilidad Mensual y Cobro Rápido Barcode
  getSalesGoals: () => apiRequest<SalesGoalProgress>('/merchants/me/goals'),
  saveSalesGoals: (data: { daily_goal_cents?: number; monthly_goal_cents?: number }) =>
    apiRequest<SalesGoalProgress>('/merchants/me/goals', { method: 'PUT', body: JSON.stringify(data) }),
  getCustomersCrm: (q?: string) =>
    apiRequest<CustomerCrmResponse>(q ? `/merchants/me/customers?q=${encodeURIComponent(q)}` : '/merchants/me/customers'),
  getMonthlyAccounting: (month?: string) =>
    apiRequest<MonthlyAccountingReport>(
      month ? `/merchants/me/accounting/monthly?month=${encodeURIComponent(month)}` : '/merchants/me/accounting/monthly'
    ),
  findProductByBarcode: (code: string) =>
    apiRequest<{ product: { id: string; name: string; price_cents: number; barcode: string; stock: number | null } }>(
      `/merchants/me/products/by-barcode/${encodeURIComponent(code)}`
    ),
  quickCatalogSale: (data: {
    items: Array<{ product_id: string; qty: number }>;
    channel?: 'CASH' | 'YAPE' | 'PLIN' | 'BANK';
    payer_name?: string;
  }) =>
    apiRequest<{ sale_id: string; total_cents: number; concept: string; source: string; items_count: number }>(
      '/merchants/me/products/quick-sale',
      { method: 'POST', body: JSON.stringify(data) }
    ),
  bulkImportProducts: (items: Array<{ name: string; price_cents: number; barcode?: string | null; stock?: number | null }>) =>
    apiRequest<{ created: number; updated: number; skipped: number; total_catalog: number; products: any[] }>(
      '/merchants/me/products/bulk-import',
      { method: 'POST', body: JSON.stringify({ items }) }
    ),
  exportArcoData: () => apiRequest<Record<string, any>>('/merchants/me/arco-export'),
  voidSale: (saleId: string, reason: string) =>
    apiRequest<{ id: string; status: string; amount_cents: number; concept: string; reason: string; voided_at: string }>(
      `/merchants/me/sales/${encodeURIComponent(saleId)}/void`,
      { method: 'POST', body: JSON.stringify({ reason }) }
    ),
  recoverOpenWaSession: () =>
    apiRequest<{ configured: boolean; healthy: boolean; status: string; recovered: boolean }>('/agent/openwa/recover', {
      method: 'POST'
    })
};

export interface SalesGoalProgress {
  date: string;
  month: string;
  daily_goal_cents: number;
  monthly_goal_cents: number;
  today_cents: number;
  month_cents: number;
  daily_pct: number;
  monthly_pct: number;
  daily_achieved: boolean;
  streak_days: number;
  low_stock_products: Array<{ id: string; name: string; price_cents: number; barcode: string | null; stock: number }>;
}

export interface CustomerCrmItem {
  key: string;
  name: string;
  phone: string | null;
  total_spent_cents: number;
  orders_count: number;
  pending_fiado_cents: number;
  last_activity_at: string;
  favorite_channel: string;
  tags: string[];
  whatsapp_url: string;
}

export interface CustomerCrmResponse {
  total_customers: number;
  with_fiado_count: number;
  vip_count: number;
  customers: CustomerCrmItem[];
}

export interface MonthlyAccountingReport {
  month: string;
  business_name: string;
  ruc: string | null;
  is_formal: boolean;
  gross_sales_cents: number;
  sales_count: number;
  total_expenses_cents: number;
  expenses_count: number;
  net_profit_cents: number;
  tax_base_cents: number;
  estimated_igv_cents: number;
  pending_fiado_cents: number;
  by_channel: Record<string, number>;
  expenses_by_category: Record<string, number>;
  filename: string;
  csv: string;
  whatsapp_summary: string;
  whatsapp_url: string;
}

export interface ReceivableItem {
  id: string;
  customer_name: string;
  customer_phone: string | null;
  concept: string;
  total_cents: number;
  paid_cents: number;
  remaining_cents: number;
  status: string;
  due_date: string | null;
  is_overdue: boolean;
  last_reminded_at: string | null;
  created_at: string;
}

export interface ReceivablesResponse {
  summary: { open_count: number; total_pending_cents: number; overdue_count: number };
  items: ReceivableItem[];
}

export interface ExpenseItem {
  id: string;
  category: string;
  description: string;
  amount_cents: number;
  channel: string;
  occurred_at: string;
}

export interface ExpensesResponse {
  period: string;
  date: string;
  total_cents: number;
  count: number;
  by_category: Record<string, number>;
  items: ExpenseItem[];
}

export interface CashierLinkPayload {
  id: string;
  label: string;
  token: string;
  path: string;
  url: string;
  active: boolean;
  created_at: string;
  last_used_at: string | null;
}
