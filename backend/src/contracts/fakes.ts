/**
 * Contrato C5 — Implementaciones falsas deterministas (`Fake*`) de C1 y C2.
 * Sin red, sin reloj de sistema, reutilizando `computeFees` entero de `security/pricing.ts`.
 * No incluye `FakeBsale` (PENDIENTE DE DECISIÓN: S9 no tiene mocks de Bsale en el repo).
 */

import { computeFees } from '../security/pricing.js';
import { CreditError, type CreditScoring, type ScoringDecision, type ScoringInput } from './credit.js';
import {
  PaymentGatewayError,
  canTransitionPaymentState,
  proportionalFeeReversalCents,
  webhookTargetState,
  type ChargeRequest,
  type ChargeResult,
  type ChargeStatus,
  type PaymentGateway,
  type PaymentRailState,
  type PaymentWebhookEvent,
  type RefundRequest,
  type RefundResult,
  type SettlementEvidenceSource,
  type SettlementRecord,
} from './payments.js';

interface FakeChargeEntry {
  merchant_id: string;
  amount_cents: number;
  fee_base_cents: number;
  fee_igv_cents: number;
  fee_cents: number;
  net_cents: number;
  refunded_cents: number;
  state: PaymentRailState;
  created_at: string;
  paid_at: string | null;
  settled_at: string | null;
  evidence_source: SettlementEvidenceSource | null;
}

export class FakePaymentGateway implements PaymentGateway {
  private seq = 0;
  private readonly charges = new Map<string, FakeChargeEntry>();
  private readonly byIdempotency = new Map<string, string>();
  private readonly processedEvents = new Set<string>();
  private readonly refunds: RefundResult[] = [];
  private readonly refundsByIdempotency = new Map<string, RefundResult>();

  async createCharge(req: ChargeRequest): Promise<ChargeResult> {
    if (!Number.isInteger(req.amount_cents) || req.amount_cents <= 0) {
      throw new PaymentGatewayError('INVALID_AMOUNT', 'El monto debe ser entero positivo en céntimos.');
    }
    if (req.currency !== 'PEN') {
      throw new PaymentGatewayError('INVALID_CURRENCY', 'Solo se admite moneda PEN.');
    }
    const existingRef = this.byIdempotency.get(req.idempotency_key);
    if (existingRef) {
      const entry = this.charges.get(existingRef)!;
      return {
        gateway_ref: existingRef,
        payment_code: `FAKE-${existingRef.slice(-4)}`,
        checkout_url: null,
        state: entry.state,
        amount_cents: entry.amount_cents,
        fee_base_cents: entry.fee_base_cents,
        fee_igv_cents: entry.fee_igv_cents,
        net_cents: entry.net_cents,
        simulated: true,
        created_at: entry.created_at,
      };
    }
    const fees = computeFees(req.amount_cents, 100);
    this.seq += 1;
    const suffix = String(this.seq).padStart(4, '0');
    const gatewayRef = `fake_chg_${suffix}`;
    const createdAt = '2026-12-31T00:00:00Z';
    this.charges.set(gatewayRef, {
      merchant_id: req.merchant_id,
      amount_cents: req.amount_cents,
      fee_base_cents: fees.base,
      fee_igv_cents: fees.igv,
      fee_cents: fees.fee,
      net_cents: fees.net,
      refunded_cents: 0,
      state: 'ST-01',
      created_at: createdAt,
      paid_at: null,
      settled_at: null,
      evidence_source: null,
    });
    this.byIdempotency.set(req.idempotency_key, gatewayRef);
    return {
      gateway_ref: gatewayRef,
      payment_code: `FAKE-${suffix}`,
      checkout_url: null,
      state: 'ST-01',
      amount_cents: req.amount_cents,
      fee_base_cents: fees.base,
      fee_igv_cents: fees.igv,
      net_cents: fees.net,
      simulated: true,
      created_at: createdAt,
    };
  }

  async applyWebhookEvent(event: PaymentWebhookEvent): Promise<boolean> {
    if (!event.signature_valid) {
      throw new PaymentGatewayError('INVALID_SIGNATURE', 'Firma de webhook inválida.');
    }
    if (this.processedEvents.has(event.event_id)) {
      return false;
    }
    const entry = this.charges.get(event.gateway_ref);
    if (!entry) {
      throw new PaymentGatewayError('NOT_FOUND', 'Cobro no encontrado.');
    }
    if (event.amount_cents !== entry.amount_cents) {
      throw new PaymentGatewayError(
        'INVALID_AMOUNT',
        `Monto de webhook (${event.amount_cents}) no coincide con cobro (${entry.amount_cents}).`
      );
    }
    const target = webhookTargetState(event.event_type);
    if (target) {
      if (!canTransitionPaymentState(entry.state, target)) {
        throw new PaymentGatewayError(
          'INVALID_STATE_TRANSITION',
          `Transición inválida ${entry.state} -> ${target}`
        );
      }
      entry.state = target;
      if (target === 'ST-02') entry.paid_at = event.occurred_at;
      if (target === 'ST-03') {
        entry.settled_at = event.occurred_at;
        entry.evidence_source = 'SANDBOX_SIMULATED';
      }
    }
    this.processedEvents.add(event.event_id);
    return true;
  }

  async getStatus(gatewayRef: string): Promise<ChargeStatus> {
    const entry = this.charges.get(gatewayRef);
    if (!entry) {
      throw new PaymentGatewayError('NOT_FOUND', 'Cobro no encontrado.');
    }
    return {
      gateway_ref: gatewayRef,
      state: entry.state,
      amount_cents: entry.amount_cents,
      paid_at: entry.paid_at,
      settled_at: entry.settled_at,
      simulated: true,
    };
  }

  async refund(req: RefundRequest): Promise<RefundResult> {
    if (!Number.isInteger(req.amount_cents) || req.amount_cents <= 0) {
      throw new PaymentGatewayError('INVALID_AMOUNT', 'El reembolso debe ser entero positivo en céntimos.');
    }
    const existing = this.refundsByIdempotency.get(req.idempotency_key);
    if (existing) {
      return existing;
    }
    const entry = this.charges.get(req.gateway_ref);
    if (!entry) {
      throw new PaymentGatewayError('NOT_FOUND', 'Cobro no encontrado.');
    }
    if (entry.state !== 'ST-02' && entry.state !== 'ST-03') {
      throw new PaymentGatewayError(
        'INVALID_STATE_TRANSITION',
        'Solo se puede reembolsar un cobro pagado (ST-02 o ST-03).'
      );
    }
    if (entry.refunded_cents + req.amount_cents > entry.amount_cents) {
      throw new PaymentGatewayError(
        'REFUND_EXCEEDS_AMOUNT',
        'El monto a reembolsar supera el saldo disponible del cobro.'
      );
    }
    entry.refunded_cents += req.amount_cents;
    const reversedFee = proportionalFeeReversalCents(
      req.amount_cents,
      entry.amount_cents,
      entry.fee_cents
    );
    const result: RefundResult = {
      refund_id: `fake_ref_${String(this.refunds.length + 1).padStart(4, '0')}`,
      gateway_ref: req.gateway_ref,
      refunded_cents: req.amount_cents,
      reversed_fee_cents: reversedFee,
      status: 'SIMULATED_APPROVED',
      simulated: true,
      processed_at: '2026-12-31T00:05:00Z',
    };
    this.refundsByIdempotency.set(req.idempotency_key, result);
    this.refunds.push(result);
    return result;
  }

  async getSettlement(gatewayRef: string): Promise<SettlementRecord> {
    const entry = this.charges.get(gatewayRef);
    if (!entry) {
      throw new PaymentGatewayError('NOT_FOUND', 'Cobro no encontrado.');
    }
    return {
      settlement_id: `fake_stl_${gatewayRef}`,
      gateway_ref: gatewayRef,
      merchant_id: entry.merchant_id,
      gross_cents: entry.amount_cents,
      fee_cents: entry.fee_cents,
      net_cents: entry.net_cents,
      settled_at: entry.settled_at,
      evidence_source: entry.evidence_source,
      simulated: true,
    };
  }
}

export class FakeCreditScoring implements CreditScoring {
  async score(input: ScoringInput): Promise<ScoringDecision> {
    if (input.identity_level < 2) {
      throw new CreditError(
        'IDENTITY_LEVEL_2_REQUIRED',
        'Se requiere identidad Nivel 2 para evaluar crédito.'
      );
    }
    let pts = 300;
    if (input.ruc_verified) pts += 100;
    const salesBonus = Math.min(20, Math.max(0, Math.floor(input.validated_sales_90d_cents / 50_000))) * 10;
    pts += salesBonus;
    pts += Math.min(10, input.on_time_installments) * 20;
    pts += Math.min(10, Math.floor(input.account_age_days / 30)) * 10;
    pts -= Math.min(10, input.overdue_installments) * 40;
    const score = Math.min(900, Math.max(300, pts));

    let approvedLevel = 1;
    let suggestedLimit = 140_000;
    let maxDownPct = 50;
    if (score >= 750) {
      approvedLevel = 4;
      suggestedLimit = 500_000;
      maxDownPct = 20;
    } else if (score >= 650) {
      approvedLevel = 3;
      suggestedLimit = 300_000;
      maxDownPct = 30;
    } else if (score >= 550) {
      approvedLevel = 2;
      suggestedLimit = 200_000;
      maxDownPct = 40;
    }
    return {
      merchant_id: input.merchant_id,
      score,
      approved_level: approvedLevel,
      suggested_limit_cents: suggestedLimit,
      max_down_payment_pct: maxDownPct,
      model_version: 'fake-v1',
      simulated: true,
    };
  }
}
