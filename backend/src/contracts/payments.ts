/**
 * Contrato C1 — Riel de pagos, estados ST-01..ST-07, webhooks e idempotencia.
 * Paridad 1:1 con `kuota-rs/crates/kuota-core/src/contracts/payments.rs`.
 * Fuente canónica: `docs/auditoria-archify/04-estados-y-riel-de-pagos.md`.
 * Invariante: todos los montos en céntimos enteros (`PEN`).
 */

export type PaymentRailState =
  | 'ST-01'
  | 'ST-02'
  | 'ST-03'
  | 'ST-04'
  | 'ST-05'
  | 'ST-06'
  | 'ST-07';

export const PAYMENT_RAIL_STATE_META: Record<
  PaymentRailState,
  { dbStatus: string; uiLabelEs: string; terminal: boolean }
> = {
  'ST-01': { dbStatus: 'ACTIVE', uiLabelEs: 'Pendiente de pago', terminal: false },
  'ST-02': { dbStatus: 'PAID', uiLabelEs: 'Por confirmar', terminal: false },
  'ST-03': { dbStatus: 'PAID', uiLabelEs: 'Cancelado', terminal: true },
  'ST-04': { dbStatus: 'EXPIRED', uiLabelEs: 'Vencido', terminal: true },
  'ST-05': { dbStatus: 'FAILED', uiLabelEs: 'Fallido', terminal: true },
  'ST-06': { dbStatus: 'CANCELLED', uiLabelEs: 'Anulado', terminal: true },
  'ST-07': { dbStatus: 'AKUOTAS_PENDING', uiLabelEs: 'Por cobrar', terminal: false },
};

const VALID_TRANSITIONS: Record<PaymentRailState, ReadonlyArray<PaymentRailState>> = {
  'ST-01': ['ST-02', 'ST-04', 'ST-05', 'ST-06'],
  'ST-02': ['ST-03'],
  'ST-03': [],
  'ST-04': [],
  'ST-05': [],
  'ST-06': [],
  'ST-07': [],
};

export function canTransitionPaymentState(from: PaymentRailState, to: PaymentRailState): boolean {
  return VALID_TRANSITIONS[from].includes(to);
}

export type PaymentWebhookEventType =
  | 'ticket.pending'
  | 'ticket.paid'
  | 'ticket.expired'
  | 'ticket.failed'
  | 'ticket.cancelled'
  | 'settlement.completed'
  | 'refund.completed'
  | 'dispute.opened';

export function webhookTargetState(eventType: PaymentWebhookEventType): PaymentRailState | null {
  switch (eventType) {
    case 'ticket.pending':
      return 'ST-01';
    case 'ticket.paid':
      return 'ST-02';
    case 'ticket.expired':
      return 'ST-04';
    case 'ticket.failed':
      return 'ST-05';
    case 'ticket.cancelled':
      return 'ST-06';
    case 'settlement.completed':
      return 'ST-03';
    case 'refund.completed':
    case 'dispute.opened':
      return null;
  }
}

export type SettlementEvidenceSource = 'GATEWAY_360_PAY' | 'BANK_STATEMENT' | 'SANDBOX_SIMULATED';

export interface ChargeRequest {
  merchant_id: string;
  link_id: string;
  amount_cents: number;
  currency: 'PEN';
  concept: string;
  pos_label?: string | null;
  customer_phone?: string | null;
  expires_at: string;
  idempotency_key: string;
}

export interface ChargeResult {
  gateway_ref: string;
  payment_code: string;
  checkout_url: string | null;
  state: PaymentRailState;
  amount_cents: number;
  fee_base_cents: number;
  fee_igv_cents: number;
  net_cents: number;
  simulated: boolean;
  created_at: string;
}

export interface ChargeStatus {
  gateway_ref: string;
  state: PaymentRailState;
  amount_cents: number;
  paid_at: string | null;
  settled_at: string | null;
  simulated: boolean;
}

export interface RefundRequest {
  gateway_ref: string;
  amount_cents: number;
  reason: string;
  idempotency_key: string;
}

export interface RefundResult {
  refund_id: string;
  gateway_ref: string;
  refunded_cents: number;
  reversed_fee_cents: number;
  status: string;
  simulated: boolean;
  processed_at: string;
}

export interface SettlementRecord {
  settlement_id: string;
  gateway_ref: string;
  merchant_id: string;
  gross_cents: number;
  fee_cents: number;
  net_cents: number;
  settled_at: string | null;
  evidence_source: SettlementEvidenceSource | null;
  simulated: boolean;
}

export interface PaymentWebhookEvent {
  event_id: string;
  gateway: string;
  event_type: PaymentWebhookEventType;
  gateway_ref: string;
  amount_cents: number;
  occurred_at: string;
  signature_valid: boolean;
  idempotency_key: string;
}

export type PaymentGatewayErrorCode =
  | 'SANDBOX_BLOCKED_IN_PRODUCTION'
  | 'PAYMENT_GATEWAY_REQUIRED'
  | 'PAY360_UNAVAILABLE'
  | 'INVALID_AMOUNT'
  | 'INVALID_CURRENCY'
  | 'INVALID_STATE_TRANSITION'
  | 'DUPLICATE_EVENT'
  | 'INVALID_SIGNATURE'
  | 'NOT_FOUND'
  | 'REFUND_EXCEEDS_AMOUNT';

export class PaymentGatewayError extends Error {
  constructor(
    public readonly code: PaymentGatewayErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'PaymentGatewayError';
  }
}

export interface PaymentGateway {
  createCharge(req: ChargeRequest): Promise<ChargeResult>;
  getStatus(gatewayRef: string): Promise<ChargeStatus>;
  refund(req: RefundRequest): Promise<RefundResult>;
  getSettlement(gatewayRef: string): Promise<SettlementRecord>;
}

/** Reversión proporcional de comisión en céntimos enteros (`floor`), sin `float`. */
export function proportionalFeeReversalCents(
  refundAmountCents: number,
  originalAmountCents: number,
  originalFeeCents: number
): number {
  if (
    !Number.isInteger(refundAmountCents) ||
    !Number.isInteger(originalAmountCents) ||
    !Number.isInteger(originalFeeCents) ||
    refundAmountCents <= 0 ||
    originalAmountCents <= 0 ||
    originalFeeCents <= 0
  ) {
    return 0;
  }
  const clamped = Math.min(refundAmountCents, originalAmountCents);
  return Number((BigInt(clamped) * BigInt(originalFeeCents)) / BigInt(originalAmountCents));
}
