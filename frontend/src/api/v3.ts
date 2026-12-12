// Cliente API tipado para Kuota App v3 (Fase 3: Tienda Agentic + Saldo/Agente Comprador · Fase 4: Cashback 2.5%, BNPL 0%, Red Proveedores y Crédito).
import { apiRequest } from './client';
import { getBuyerId, getBuyerToken } from './v2';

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

// ── Tipos Fase 3 · Tienda Agentic Commerce ────────────────────────────────────
export interface MerchantStore {
  merchant_id: string;
  slug: string;
  title: string;
  tagline: string | null;
  whatsapp_phone: string | null;
  logo_url?: string | null;
  active: boolean;
  status?: 'DRAFT' | 'LIVE' | 'PAUSED';
  accept_ai_agents: boolean;
  agents_mode?: 'ALL' | 'KUOTA_ONLY' | 'NONE';
  agent_max_order_cents?: number;
  schedule_text?: string;
  return_policy_text?: string;
  return_window_days?: number;
  theme_color: string;
  accent_color?: string | null;
  bg_color?: string | null;
  hero_title?: string | null;
  hero_subtitle?: string | null;
  banner_url?: string | null;
  announcement_bar?: string | null;
  announcement_enabled?: boolean;
  font_family?: 'PLUS_JAKARTA' | 'INTER' | 'PLAYFAIR' | 'SPACE_GROTESK' | 'SYSTEM';
  layout_style?: 'GRID' | 'EDITORIAL' | 'MINIMAL' | 'CATALOG';
  button_radius?: 'SM' | 'MD' | 'FULL';
  footer_text?: string | null;
  instagram_url?: string | null;
  tiktok_url?: string | null;
  facebook_url?: string | null;
  seo_title?: string | null;
  seo_description?: string | null;
  show_whatsapp_fab?: boolean;
  show_agent_badge?: boolean;
  published_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoreProductItem {
  id: string;
  product_id: string;
  name: string;
  price_cents: number;
  compare_at_price_cents?: number | null;
  description: string;
  rich_description_html?: string;
  photos: string[];
  category: string;
  collections?: string[];
  tags?: string[];
  variants: Array<{ name: string; options: string[] }>;
  stock: number | null;
  reserved_stock: number;
  available_stock: number | null;
  visible: boolean;
  status?: 'PUBLISHED' | 'DRAFT' | 'ARCHIVED';
  hidden_from_storefront?: boolean;
  sku?: string | null;
  weight_grams?: number;
  weight_unit?: 'g' | 'kg';
  agent_excluded: boolean;
  is_frequent: boolean;
}

export interface DeliveryMethodItem {
  id?: string;
  type: 'PICKUP' | 'LOCAL' | 'PROVINCE';
  label: string;
  zones: string[];
  fee_cents: number;
  eta_text: string;
  active: boolean;
}

export interface MyStoreResponse {
  is_formal: boolean;
  merchant_name?: string;
  merchant_zone?: string | null;
  merchant_district?: string | null;
  merchant_address?: string | null;
  has_agent_store_plan?: boolean;
  active_agent_plan?: string | null;
  plan_pricing?: { code: string; name: string; monthly_cents: number; conversations: string };
  suggested_slug: string;
  store: MerchantStore | null;
  storefront_url: string | null;
  studio_url?: string | null;
  legacy_storefront_url?: string | null;
  agent_manifest_url: string | null;
  ucp_url?: string | null;
  mcp_url?: string | null;
  catalog_count: number;
  catalog: StoreProductItem[];
  collections?: Array<{ id: string; slug: string; name: string; description: string; image_url: string | null; sort_order: number; active: boolean }>;
  delivery_methods?: DeliveryMethodItem[];
  pending_refunds_count?: number;
  stats: {
    total_orders: number;
    paid_orders: number;
    revenue_cents: number;
    awaiting_accept_count?: number;
    by_channel?: { web_cents: number; whatsapp_cents: number; kuota_agent_cents: number; external_agent_cents: number };
  };
}

export interface OrderRefund {
  id: string;
  order_id: string;
  merchant_id: string;
  buyer_id: string | null;
  amount_cents: number;
  reason: string;
  evidence_photo_url?: string | null;
  proof_ref?: string | null;
  proof_channel?: string | null;
  status: 'REQUESTED' | 'APPROVED_AWAITING_PROOF' | 'COMPLETED' | 'REJECTED' | 'DISPUTED';
  merchant_response?: string | null;
  credit_note_number?: string | null;
  buyer_name?: string | null;
  boleta_number?: string | null;
  created_at: string;
  resolved_at?: string | null;
}

export interface StoreOrder {
  id: string;
  store_slug: string;
  store_name?: string;
  buyer_name: string | null;
  buyer_phone: string | null;
  channel: 'WEB_STORE' | 'BUYER_AGENT' | 'WHATSAPP_CATALOG' | 'WEB' | 'WHATSAPP' | 'KUOTA_AGENT' | 'EXTERNAL_AGENT';
  agent_id?: string | null;
  agent_name?: string | null;
  items: Array<{ product_id: string; name: string; price_cents: number; qty: number; variant?: string }>;
  subtotal_cents?: number;
  shipping_cents?: number;
  total_cents: number;
  delivery_type?: 'PICKUP' | 'LOCAL' | 'PROVINCE';
  delivery_address?: string | null;
  delivery_district?: string | null;
  delivery_eta?: string | null;
  delivery_code?: string | null;
  payment_method: 'KUOTA_BALANCE' | 'KUOTA_PAYMENTS' | 'YAPE_PLIN' | 'PAY360_COUPON';
  status: 'PENDING' | 'PENDING_PAYMENT' | 'PAID' | 'ACCEPTED' | 'REJECTED' | 'SHIPPED' | 'DELIVERED' | 'FULFILLED' | 'CANCELLED' | 'REFUNDED';
  boleta_number: string | null;
  rejection_reason?: string | null;
  expires_at?: string | null;
  created_at: string;
  paid_at: string | null;
  accepted_at?: string | null;
  shipped_at?: string | null;
  delivered_at?: string | null;
  rating?: number | null;
  rating_comment?: string | null;
  payment?: {
    payment_code: string;
    qr_payload?: string;
    status: string;
    expires_at: string;
    paid_at?: string | null;
    settled_at?: string | null;
    pay360_fee_cents?: number;
    kuota_fee_cents?: number;
    mode?: string;
    instructions?: { steps: string[]; sandbox_label?: string | null; payment_code: string; amount_formatted: string };
  } | null;
  refund?: OrderRefund | null;
  refunds?: OrderRefund[];
}

export interface BuyerBudgetSummary {
  monthly_cents: number;
  per_order_max_cents: number;
  daily_cents?: number | null;
  limits_configured?: boolean;
  limits_configured_at?: string | null;
  spent_this_month_cents: number;
  pending_orders_cents?: number;
  pending_orders_count?: number;
  max_pending_orders?: number;
  spent_today_cents?: number;
  remaining_month_cents: number;
  remaining_today_cents?: number | null;
  effective_max_next_order_cents?: number;
  category_caps: Record<string, number>;
  auto_approve: boolean;
  payment_mode: 'MODE_A_APPROVE_IN_BANK';
  custody: false;
  mode_b_available: false;
  learned_preferences: Array<{ id: string; kind: string; label: string; merchant_id?: string | null; rating?: number | null; created_at: string }>;
  monthly_orders: Array<{ id: string; store_slug: string; store_name: string; total_cents: number; status: string; created_at: string }>;
}

export interface BuyerNetworkStore {
  slug: string;
  title: string;
  tagline: string | null;
  logo_url: string | null;
  theme_color: string;
  category: string;
  zone: string | null;
  district: string | null;
  schedule_text: string | null;
  ruc_verified: boolean;
  pay360_ready: boolean;
  agents_mode: string;
  agent_max_order_cents: number;
  product_count: number;
  min_price_cents: number | null;
  delivery_types: string[];
  featured_products: Array<{ id: string; name: string; price_cents: number; category: string; photo_url: string | null }>;
  storefront_url: string;
  ucp_url: string;
}

export interface BuyerNetworkStoresResponse {
  total: number;
  payment_mode: string;
  categories: string[];
  districts: string[];
  stores: BuyerNetworkStore[];
}

export interface BuyerAgentProposal {
  id: string;
  group_id: string;
  store_slug: string;
  store_name: string;
  items: Array<{ product_id: string; name: string; price_cents: number; qty: number }>;
  subtotal_cents: number;
  shipping_cents: number;
  total_cents: number;
  delivery_type: 'PICKUP' | 'LOCAL' | 'PROVINCE';
  eta_text: string;
  reasoning: string;
  status: 'PROPOSED' | 'CHOSEN' | 'EXPIRED' | 'DISMISSED';
  order_id?: string | null;
  expires_at: string;
}

export interface BuyerAgentChatMessage {
  id: string;
  sender: 'BUYER' | 'AGENT' | 'SYSTEM';
  channel: 'APP' | 'VOICE' | 'WHATSAPP';
  body: string;
  proposal_group_id?: string | null;
  created_at: string;
}

// ── Tipos Fase 3 · Comprador (Saldo + Agente) ─────────────────────────────────
export interface BuyerWalletTxn {
  id: string;
  kind: 'TOPUP' | 'PURCHASE' | 'REFUND';
  amount_cents: number;
  balance_after_cents: number;
  reference_id: string | null;
  description: string | null;
  mode: string;
  created_at: string;
}

export interface BuyerAgentSettings {
  active: boolean;
  max_per_order_cents: number;
  require_confirmation_over_cents: number;
  allowed_categories: string[];
}

export interface BuyerAgentOrder {
  id: string;
  prompt: string;
  matched_merchant_id: string | null;
  matched_merchant_name: string | null;
  matched_store_slug: string | null;
  matched_product_id: string | null;
  matched_product_name: string | null;
  matched_price_cents: number | null;
  status: 'QUOTED' | 'AWAITING_CONFIRMATION' | 'PAID' | 'CANCELLED';
  store_order_id: string | null;
  agent_reasoning: string | null;
  created_at: string;
  resolved_at: string | null;
}

// ── Tipos Fase 4 · Cashback, Red de Proveedores, BNPL y Crédito ──────────────
export interface CashbackResponse {
  wallet: {
    balance_cents: number;
    total_earned_cents: number;
    total_spent_network_cents: number;
    total_withdrawn_cents: number;
    updated_at: string;
  };
  rate_info: {
    market_pos_pct: number;
    kuota_pos_pct: number;
    cashback_pct: number;
    network_bonus_default_pct: number;
    examples: Array<{ sale_cents: number; cashback_cents: number }>;
  };
  settlement_account: string | null;
  ledger: Array<{
    id: string;
    kind: 'EARNED' | 'SPENT_NETWORK' | 'WITHDRAWN';
    amount_cents: number;
    discount_bonus_cents: number;
    ref_id: string | null;
    description: string | null;
    created_at: string;
  }>;
}

export interface NetworkSupplier {
  id: string;
  name: string;
  kind: 'AFFILIATED' | 'MERCHANT_SUPPLIER';
  category: string;
  network_discount_pct: number;
  min_order_cents: number;
  accepts_bnpl: boolean;
  accepts_cashback: boolean;
  accepts_credit: boolean;
  delivery_zones: string | null;
  whatsapp_orders: string | null;
  ruc_verified: boolean;
  is_self: boolean;
  sample_products: Array<{ name: string; price_cents: number }>;
}

export interface MySupplierProfile {
  active: boolean;
  wholesale_category: string;
  min_order_cents: number;
  network_discount_pct: number;
  accepts_bnpl: boolean;
  accepts_cashback: boolean;
  accepts_credit: boolean;
  delivery_zones: string;
  whatsapp_orders: string | null;
  total_network_sales_cents?: number;
}

export interface BnplOrder {
  id: string;
  supplier_id: string;
  supplier_name: string;
  description: string;
  principal_cents: number;
  cashback_applied_cents: number;
  discount_cents: number;
  financed_cents: number;
  grace_days: number;
  interest_rate_bps: number;
  interest_cents: number;
  total_due_cents: number;
  status: 'ACTIVE_GRACE' | 'CONVERTED_CREDIT' | 'PAID' | 'CANCELLED';
  due_grace_at: string;
  due_credit_at: string;
  paid_at: string | null;
  created_at: string;
}

export interface BnplOverview {
  is_formal: boolean;
  limit_cents: number;
  used_cents: number;
  available_cents: number;
  grace_days: number;
  on_time_count: number;
  next_grace_tier: { target_on_time: number; next_grace_days: number; remaining: number } | null;
  credit_conversion_rate_bps: number;
  credit_conversion_term_days: number;
  validated_sales_count: number;
  cashback_balance_cents: number;
  active_orders: BnplOrder[];
  history_orders: BnplOrder[];
}

export interface Phase4Summary {
  cashback: { balance_cents: number; total_earned_cents: number };
  bnpl: { limit_cents: number; available_cents: number; grace_days: number; on_time_count: number; active_count: number };
  credit: { level: number; limit_cents: number; used_cents: number; available_cents: number; score: number; tier: string };
  supplier: { active: boolean; network_discount_pct: number; total_network_sales_cents: number };
  store: { active: boolean; slug: string | null };
}

export interface MerchantMcpConnector {
  id: string;
  client_name: string;
  token_prefix: string;
  auth_method: 'OAUTH_2_1' | 'MANUAL_TOKEN' | string;
  scopes: string[];
  status: 'ACTIVE' | 'REVOKED' | string;
  active_refresh_tokens?: number;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface MerchantMcpActivityItem {
  id: string;
  connector_id: string | null;
  client_name: string;
  tool_name: string;
  summary: string;
  status_code: number;
  created_at: string;
}

export interface MerchantMcpConnectorsResponse {
  mcp_store_oauth_url: string;
  mcp_merchant_oauth_url: string;
  mcp_public_url: string;
  oauth_authorization_server: string;
  mcp_endpoints: string[];
  tools_count: number;
  connectors: MerchantMcpConnector[];
  recent_activity: MerchantMcpActivityItem[];
}

export interface ReconciliationOverviewResponse {
  summary: {
    matched_count: number;
    auto_matched_count: number;
    needs_review_count: number;
    unmatched_count: number;
    duplicate_alerts_count: number;
    rejected_count: number;
    reconciled_cents: number;
    pending_cents: number;
    bank_total_entries: number;
    bank_matched_entries: number;
    bank_unmatched_entries: number;
    bank_total_cents: number;
  };
  vouchers: Array<{
    id: string;
    source: string;
    channel: string;
    amount_cents: number;
    operation_ref: string | null;
    security_code: string | null;
    payer_name: string | null;
    customer_phone: string | null;
    order_id: string | null;
    status: string;
    confidence_score: number;
    match_reason: string | null;
    image_url?: string | null;
    image_sha256?: string | null;
    ocr_provider?: string | null;
    created_at: string;
  }>;
  bank_entries: Array<{
    id: string;
    source: string;
    bank_name: string;
    channel: string;
    amount_cents: number;
    operation_ref: string | null;
    payer_name: string | null;
    description: string;
    status: string;
    occurred_at: string;
  }>;
}

export const v3Api = {
  // Fase 3 · Tienda Agentic Commerce (Comercio T1–T6 & Pedidos O1–O3)
  getMyStore: () => apiRequest<MyStoreResponse>('/store/me'),
  saveMyStore: (data: {
    slug?: string;
    title?: string;
    tagline?: string;
    whatsapp_phone?: string;
    logo_url?: string | null;
    active?: boolean;
    status?: 'DRAFT' | 'LIVE' | 'PAUSED';
    accept_ai_agents?: boolean;
    agents_mode?: 'ALL' | 'KUOTA_ONLY' | 'NONE';
    agent_max_order_cents?: number;
    schedule_text?: string;
    return_policy_text?: string;
    return_window_days?: number;
    theme_color?: string;
  }) =>
    apiRequest<{ store: MerchantStore; storefront_url: string; ucp_url?: string; mcp_url?: string; agent_manifest_url: string }>('/store/me', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  publishMyStore: () => apiRequest<{ status: string; store: MerchantStore; storefront_url: string }>('/store/me/publish', { method: 'POST', body: '{}' }),
  pauseMyStore: () => apiRequest<{ status: string; paused: boolean }>('/store/me/pause', { method: 'POST', body: '{}' }),
  getStoreProducts: () => apiRequest<{ items: StoreProductItem[] }>('/store/me/products'),
  updateStoreProduct: (
    productId: string,
    data: { description?: string; photos?: string[]; category?: string; variants?: Array<{ name: string; options: string[] }>; stock?: number | null; visible?: boolean; agent_excluded?: boolean }
  ) =>
    apiRequest<{ product: StoreProductItem }>(`/store/me/products/${encodeURIComponent(productId)}`, {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  suggestStoreProductDesc: (productId: string, category?: string) =>
    apiRequest<{ suggestion: string }>(`/store/me/products/${encodeURIComponent(productId)}/suggest-description`, {
      method: 'POST',
      body: JSON.stringify({ category })
    }),
  getStoreDelivery: () => apiRequest<{ methods: DeliveryMethodItem[] }>('/store/me/delivery'),
  saveStoreDelivery: (methods: DeliveryMethodItem[]) =>
    apiRequest<{ methods: DeliveryMethodItem[] }>('/store/me/delivery', {
      method: 'PUT',
      body: JSON.stringify({ methods })
    }),
  saveStoreAgents: (data: { agents_mode: 'ALL' | 'KUOTA_ONLY' | 'NONE'; agent_max_order_cents: number; excluded_product_ids?: string[] }) =>
    apiRequest<{ agents_mode: string; agent_max_order_cents: number; updated: boolean }>('/store/me/agents', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),
  getMyStoreOrders: (status?: string, channel?: string) => {
    const sp = new URLSearchParams();
    if (status && status !== 'ALL') sp.set('status', status);
    if (channel && channel !== 'ALL') sp.set('channel', channel);
    const qs = sp.toString();
    return apiRequest<{ items: StoreOrder[]; refunds?: OrderRefund[] }>(`/store/me/orders${qs ? `?${qs}` : ''}`);
  },
  acceptStoreOrder: (id: string) => apiRequest<StoreOrder>(`/store/me/orders/${encodeURIComponent(id)}/accept`, { method: 'POST', body: '{}' }),
  rejectStoreOrder: (id: string, reason: string) =>
    apiRequest<StoreOrder>(`/store/me/orders/${encodeURIComponent(id)}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }),
  shipStoreOrder: (id: string) => apiRequest<StoreOrder>(`/store/me/orders/${encodeURIComponent(id)}/ship`, { method: 'POST', body: '{}' }),
  deliverStoreOrder: (id: string, delivery_code: string) =>
    apiRequest<StoreOrder>(`/store/me/orders/${encodeURIComponent(id)}/deliver`, { method: 'POST', body: JSON.stringify({ delivery_code }) }),
  fulfillStoreOrder: (id: string) =>
    apiRequest<{ id: string; status: string }>(`/store/me/orders/${encodeURIComponent(id)}/fulfill`, {
      method: 'POST',
      body: '{}'
    }),
  getMyStoreRefunds: () => apiRequest<{ items: OrderRefund[] }>('/store/me/refunds'),
  resolveStoreRefund: (orderId: string, refundId: string, data: { decision: 'APPROVE' | 'REJECT'; proof_ref?: string; proof_channel?: 'YAPE' | 'TRANSFER'; response?: string }) =>
    apiRequest<OrderRefund>(`/store/me/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify(data)
    }),

  // Fase 3b · Comprador (Presupuesto autorizado B1/B7, Red de Comercios, Chat B2, Propuestas B3, Pago 360 Pay B4, Pedidos B5/B6, Aprendizaje B8)
  activateBuyerFromMerchant: (data?: { device_id?: string; device_label?: string }) =>
    apiRequest<{ created: boolean; buyer_id: string; buyer_token: string; buyer: any }>('/buyer/activate-from-merchant', {
      method: 'POST',
      body: JSON.stringify(data || {})
    }),
  getBuyerNetworkStores: (params?: { q?: string; category?: string; district?: string }) => {
    const sp = new URLSearchParams();
    if (params?.q?.trim()) sp.set('q', params.q.trim());
    if (params?.category?.trim() && params.category !== 'ALL') sp.set('category', params.category.trim());
    if (params?.district?.trim() && params.district !== 'ALL') sp.set('district', params.district.trim());
    const qs = sp.toString();
    return buyerRequest<BuyerNetworkStoresResponse>(`/buyer/network/stores${qs ? `?${qs}` : ''}`);
  },
  getBuyerBudget: () => buyerRequest<BuyerBudgetSummary>('/buyer/budget'),
  updateBuyerBudget: (data: {
    monthly_cents?: number;
    per_order_max_cents?: number;
    daily_cents?: number | null;
    category_caps?: Record<string, number>;
    pin: string;
  }) => buyerRequest<BuyerBudgetSummary>('/buyer/budget', { method: 'PUT', body: JSON.stringify(data) }),
  getBuyerAgentMessages: () => buyerRequest<{ messages: BuyerAgentChatMessage[]; proposals: BuyerAgentProposal[] }>('/buyer/agent/messages'),
  sendBuyerAgentMessage: (body: string, channel: 'APP' | 'VOICE' | 'WHATSAPP' = 'APP', district?: string, store_slug?: string) =>
    buyerRequest<{ group_id: string; reply: string; proposals: BuyerAgentProposal[]; budget_remaining_cents: number; per_order_max_cents: number }>(
      '/buyer/agent/messages',
      { method: 'POST', body: JSON.stringify({ body, channel, district, store_slug }) }
    ),
  chooseBuyerProposal: (proposalId: string, data?: { delivery_address?: string; delivery_district?: string }) =>
    buyerRequest<{ order: StoreOrder; payment: any; mode: string; sandbox: boolean }>(`/buyer/proposals/${encodeURIComponent(proposalId)}/choose`, {
      method: 'POST',
      body: JSON.stringify(data || {})
    }),
  getBuyerOrders: () => buyerRequest<{ items: StoreOrder[] }>('/buyer/orders'),
  confirmBuyerOrderDelivery: (id: string) =>
    buyerRequest<StoreOrder>(`/buyer/orders/${encodeURIComponent(id)}/confirm-delivery`, { method: 'POST', body: '{}' }),
  cancelBuyerOrder: (id: string) =>
    buyerRequest<StoreOrder>(`/buyer/orders/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),
  rateBuyerOrder: (id: string, rating: number, comment?: string) =>
    buyerRequest<{ rated: boolean; rating: number; learned_preferences: BuyerBudgetSummary['learned_preferences'] }>(
      `/buyer/orders/${encodeURIComponent(id)}/rate`,
      { method: 'POST', body: JSON.stringify({ rating, comment }) }
    ),
  requestBuyerOrderRefund: (id: string, reason: string, evidence_photo_url?: string) =>
    buyerRequest<OrderRefund>(`/buyer/orders/${encodeURIComponent(id)}/refunds`, {
      method: 'POST',
      body: JSON.stringify({ reason, evidence_photo_url })
    }),
  deleteBuyerLearnedPref: (itemId: string) =>
    buyerRequest<{ deleted: boolean; items: BuyerBudgetSummary['learned_preferences'] }>(`/buyer/learned-preferences/${encodeURIComponent(itemId)}`, {
      method: 'DELETE'
    }),
  clearBuyerLearnedPrefs: () =>
    buyerRequest<{ cleared: boolean; items: BuyerBudgetSummary['learned_preferences'] }>('/buyer/learned-preferences', { method: 'DELETE' }),
  simulatePay360Order: (order_id: string, method: 'YAPE' | 'PLIN' | 'BANK' = 'YAPE') =>
    apiRequest<{ sandbox: boolean; sandbox_label: string; webhook: any }>('/sandbox/360pay/pay-order', {
      method: 'POST',
      body: JSON.stringify({ order_id, method })
    }),

  // Fase 3 · Comprador (Saldo Prepagado + Agente de Compras)
  topupBuyerWallet: (amount_cents: number, method: 'CARD' | 'YAPE' | 'PLIN' = 'CARD') =>
    buyerRequest<{ txn_id: string; balance_cents: number; amount_cents: number; sandbox: boolean }>('/buyer/wallet/topup', {
      method: 'POST',
      body: JSON.stringify({ amount_cents, method })
    }),
  getBuyerWalletTxns: () =>
    buyerRequest<{
      wallet: { balance_cents: number; total_recharged_cents: number; total_spent_cents: number; model: string; withdrawable: boolean };
      items: BuyerWalletTxn[];
    }>('/buyer/wallet/txns'),
  updateBuyerAgentSettings: (settings: Partial<BuyerAgentSettings>) =>
    buyerRequest<BuyerAgentSettings>('/buyer/agent/settings', {
      method: 'PUT',
      body: JSON.stringify(settings)
    }),
  requestBuyerAgent: (prompt: string, auto_buy = false) =>
    buyerRequest<{
      order: BuyerAgentOrder;
      auto_executed: boolean;
      has_enough_balance?: boolean;
      wallet_balance_cents: number;
      store_order?: StoreOrder;
    }>('/buyer/agent/request', {
      method: 'POST',
      body: JSON.stringify({ prompt, auto_buy })
    }),
  getBuyerAgentOrders: () => buyerRequest<{ items: BuyerAgentOrder[] }>('/buyer/agent/orders'),
  confirmBuyerAgentOrder: (id: string) =>
    buyerRequest<{ order: BuyerAgentOrder; boleta_number: string | null; wallet_balance_cents: number }>(
      `/buyer/agent/orders/${encodeURIComponent(id)}/confirm`,
      { method: 'POST', body: '{}' }
    ),
  cancelBuyerAgentOrder: (id: string) =>
    buyerRequest<{ id: string; status: string }>(`/buyer/agent/orders/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: '{}'
    }),

  // Kuota v5.0 · Conectores BYO-Agent MCP (Claude / ChatGPT / Grok) y Mandatos Delegados AP2
  getBuyerMcpConnectors: () =>
    buyerRequest<{
      mcp_server_url: string;
      ucp_discovery_url: string;
      instructions: { claude: string; chatgpt: string; grok: string };
      connectors: Array<{
        id: string;
        client_name: string;
        token_prefix: string;
        scopes: string[];
        status: 'ACTIVE' | 'REVOKED' | string;
        last_used_at: string | null;
        created_at: string;
        revoked_at: string | null;
      }>;
    }>('/buyer/mcp-connectors'),
  createBuyerMcpConnector: (data: { client_name: string; pin: string }) =>
    buyerRequest<{
      connector: { id: string; client_name: string; token_prefix: string; scopes: string[]; status: string; created_at: string };
      token: string;
      mcp_server_url: string;
      header: string;
      note: string;
    }>('/buyer/mcp-connectors', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  revokeBuyerMcpConnector: (id: string) =>
    buyerRequest<{ id: string; status: string; revoked_at: string }>(`/buyer/mcp-connectors/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  getBuyerMandates: () =>
    buyerRequest<{
      protocol: string;
      items: Array<{
        id: string;
        label: string;
        connector_id: string | null;
        max_per_order_cents: number;
        monthly_limit_cents: number;
        spent_this_month_cents: number;
        remaining_monthly_cents: number;
        allowed_categories: string[];
        allowed_merchants: string[];
        payment_rail: 'KUOTA_BALANCE' | 'PAY360_COUPON' | string;
        signature_fingerprint: string;
        status: 'ACTIVE' | 'REVOKED' | 'EXPIRED' | string;
        expires_at: string;
        last_used_at: string | null;
        created_at: string;
        revoked_at: string | null;
      }>;
    }>('/buyer/mandates'),
  createBuyerMandate: (data: {
    label: string;
    max_per_order_cents: number;
    monthly_limit_cents: number;
    connector_id?: string | null;
    payment_rail?: 'KUOTA_BALANCE' | 'PAY360_COUPON';
    valid_days?: number;
    pin: string;
  }) =>
    buyerRequest<{
      mandate: {
        id: string;
        label: string;
        max_per_order_cents: number;
        monthly_limit_cents: number;
        payment_rail: string;
        signature_fingerprint: string;
        status: string;
        expires_at: string;
      };
    }>('/buyer/mandates', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  revokeBuyerMandate: (id: string) =>
    buyerRequest<{ id: string; status: string; revoked_at: string }>(`/buyer/mandates/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: '{}'
    }),

  // Kuota v5.3 · Centro de Control MCP / OAuth 2.1 y alojamiento de fotos de producto para comercios
  getMerchantMcpConnectors: () => apiRequest<MerchantMcpConnectorsResponse>('/store/me/mcp-connectors'),
  createMerchantMcpConnector: (data: { client_name: string; pin: string }) =>
    apiRequest<{
      connector: MerchantMcpConnector;
      token: string;
      mcp_server_url: string;
      header: string;
      note: string;
    }>('/store/me/mcp-connectors', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  revokeMerchantMcpConnector: (id: string) =>
    apiRequest<{ id: string; status: string; revoked_refresh_tokens: number; revoked_at: string }>(
      `/store/me/mcp-connectors/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  revokeAllMerchantMcpConnectors: (pin: string) =>
    apiRequest<{ revoked_count: number; revoked_at: string }>('/store/me/mcp-connectors/revoke-all', {
      method: 'POST',
      body: JSON.stringify({ pin })
    }),
  uploadStoreProductMedia: (image_base64: string) =>
    apiRequest<{ media_id: string; media_url: string; mime_type: string; bytes: number }>('/store/me/media', {
      method: 'POST',
      body: JSON.stringify({ image_base64 })
    }),
  reindexStoreSemanticSearch: () =>
    apiRequest<{ indexed_count: number; model: string }>('/store/me/search/reindex', {
      method: 'POST',
      body: '{}'
    }),

  // Kuota v5.4 · Conciliación Bancaria en Tiempo Real (Vouchers WhatsApp ↔ Yape/Plin/Bancos)
  getReconciliationOverview: () =>
    apiRequest<ReconciliationOverviewResponse>('/merchants/me/reconciliation/overview'),
  importBankStatement: (data: { csv?: string; default_bank?: string; entries?: Array<Record<string, unknown>> }) =>
    apiRequest<{ imported: number; duplicates: number; skipped_rows: number; reconciliation: { auto_matched: number; needs_review: number; unmatched: number; settled_orders: string[] } | null }>(
      '/merchants/me/reconciliation/statements/import',
      { method: 'POST', body: JSON.stringify(data) }
    ),
  submitPaymentVoucher: (data: { raw_text?: string; channel?: 'YAPE' | 'PLIN' | 'BANK'; amount_soles?: number; operation_ref?: string; payer_name?: string; order_id?: string }) =>
    apiRequest<{ voucher: Record<string, unknown>; duplicate_fraud_alert: boolean; reconciled_order_id: string | null }>(
      '/merchants/me/reconciliation/vouchers',
      { method: 'POST', body: JSON.stringify(data) }
    ),
  scanVoucherScreenshot: (data: { image_base64: string; caption?: string; amount_soles?: number; operation_ref?: string; order_id?: string }) =>
    apiRequest<{
      voucher: Record<string, unknown>;
      duplicate_fraud_alert: boolean;
      reconciled_order_id: string | null;
      ocr_provider: string;
      image_url: string | null;
      image_sha256: string | null;
    }>('/merchants/me/reconciliation/vouchers/scan', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  runReconciliation: () =>
    apiRequest<{ auto_matched: number; needs_review: number; unmatched: number; settled_orders: string[] }>(
      '/merchants/me/reconciliation/run',
      { method: 'POST', body: '{}' }
    ),
  approveVoucher: (voucherId: string, entryId?: string) =>
    apiRequest<{ ok: boolean; settled_order_id: string | null }>(
      `/merchants/me/reconciliation/vouchers/${encodeURIComponent(voucherId)}/approve`,
      { method: 'POST', body: JSON.stringify({ entry_id: entryId }) }
    ),
  rejectVoucher: (voucherId: string, reason?: string) =>
    apiRequest<{ ok: boolean }>(
      `/merchants/me/reconciliation/vouchers/${encodeURIComponent(voucherId)}/reject`,
      { method: 'POST', body: JSON.stringify({ reason }) }
    ),

  // Fase 4 · Cashback 2.5%
  getCashback: () => apiRequest<CashbackResponse>('/merchants/me/cashback'),
  withdrawCashback: (amount_cents: number, pin: string) =>
    apiRequest<{ payout_id: string; amount_cents: number; destination: string; balance_after_cents: number }>(
      '/merchants/me/cashback/withdraw',
      { method: 'POST', body: JSON.stringify({ amount_cents, pin }) }
    ),

  // Fase 4 · Red de Proveedores Unificada
  getNetworkSuppliers: () => apiRequest<{ suppliers: NetworkSupplier[] }>('/merchants/me/network/suppliers'),
  getMySupplier: () => apiRequest<{ supplier: MySupplierProfile }>('/merchants/me/network/my-supplier'),
  saveMySupplier: (data: Partial<MySupplierProfile>) =>
    apiRequest<{ supplier: MySupplierProfile }>('/merchants/me/network/my-supplier', {
      method: 'PUT',
      body: JSON.stringify(data)
    }),

  // Fase 4 · BNPL Diario 0%
  getBnpl: () => apiRequest<BnplOverview>('/merchants/me/bnpl'),
  createBnplOrder: (data: {
    supplier_id: string;
    principal_cents: number;
    description: string;
    apply_cashback_cents?: number;
    pin: string;
  }) =>
    apiRequest<{ order: BnplOrder }>('/merchants/me/bnpl/orders', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  payBnplOrder: (id: string) =>
    apiRequest<{ id: string; status: string; paid_in_grace: boolean; interest_cents: number; new_grace_days: number; on_time_count: number }>(
      `/merchants/me/bnpl/orders/${encodeURIComponent(id)}/pay`,
      { method: 'POST', body: '{}' }
    ),
  convertBnplOrder: (id: string) =>
    apiRequest<{ order: BnplOrder; message: string }>(`/merchants/me/bnpl/orders/${encodeURIComponent(id)}/convert`, {
      method: 'POST',
      body: '{}'
    }),

  // Fase 4 · Crédito por Niveles + Resumen unificado
  getPhase4Summary: () => apiRequest<Phase4Summary>('/merchants/me/phase4/summary'),
  getCreditLine: () =>
    apiRequest<{
      line: { id?: string; status: string; total_limit_cents: number; used_cents: number; available_cents: number };
      level: { level: number; name: string; down_payment_pct: number };
      next_level: {
        level: number;
        name: string;
        down_payment_pct: number;
        max_line_cents: number;
        progress: { current: number; target: number };
      } | null;
      pending_installments_count: number;
    }>('/credit/line'),
  getCreditLevels: () =>
    apiRequest<Array<{ level: number; name: string; max_line_cents: number; down_payment_pct: number }>>('/credit/levels'),
  getCreditScore: () =>
    apiRequest<{
      total: number;
      level?: string;
      label?: string;
      tier?: string;
      components?: Record<string, { score: number; max: number; label?: string }>;
    }>('/credit/score/me'),
  getActiveCreditPurchase: () =>
    apiRequest<{
      id: string;
      plan: string;
      status: string;
      provider: { id: string; name: string; address?: string; phone?: string };
      total_cents: number;
      down_payment_cents: number;
      down_payment_pct: number;
      financed_cents: number;
      tea_pct: number | null;
      tcea_pct: number | null;
      installments_count: number;
      amortized_pct: number;
      installments: Array<{
        id: string;
        number: number;
        amount_cents: number;
        principal_cents: number;
        interest_cents: number;
        due_date: string;
        status: 'PENDING' | 'PAID';
        paid_at?: string | null;
      }>;
      next_installment: { id: string; number: number; total: number; due_date: string; amount_cents: number } | null;
      receipt_number: string;
      issued_at: string;
    } | null>('/credit/purchases/active'),
  simulateCredit: (purchase_cents: number, installments: number, level = 1) =>
    apiRequest<any>('/credit/simulations', {
      method: 'POST',
      body: JSON.stringify({ purchase_cents, installments, level })
    }),
  createCreditPurchase: (data: { provider_id: string; total_cents: number; installments: number; pin: string; idempotency_key: string }) =>
    apiRequest<any>('/credit/purchases', {
      method: 'POST',
      body: JSON.stringify(data)
    }),
  payCreditInstallment: (id: string) =>
    apiRequest<{
      success: boolean;
      level?: number;
      promoted?: boolean;
      purchase_settled?: boolean;
      credit_line_available_cents?: number;
    }>(`/credit/installments/${encodeURIComponent(id)}/pay`, {
      method: 'POST',
      body: '{}'
    }),
  settleCreditPurchase: (id: string) =>
    apiRequest<{
      success: boolean;
      purchase_id: string;
      status: string;
      level?: number;
      promoted?: boolean;
      message?: string;
    }>(`/credit/purchases/${encodeURIComponent(id)}/settle`, {
      method: 'POST',
      body: '{}'
    })
};
