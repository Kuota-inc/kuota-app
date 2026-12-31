import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_EVENT_DESTINATIONS,
  DEFAULT_OTP_POLICY,
  FakeCreditScoring,
  FakePaymentGateway,
  IDENTITY_LEVEL_LIMITS,
  PAYMENT_RAIL_STATE_META,
  canTransitionInstallmentStatus,
  canTransitionPaymentState,
  effectiveAnnualRatePct,
  exceedsBcrpTeaCap,
  hasPermission,
  proportionalFeeReversalCents,
} from '../src/contracts/index.js';

describe('Contratos Fase 1 (C1–C5)', () => {
  it('C1: máquina de estados ST-01..ST-07 y reversión de comisión en enteros', () => {
    assert.equal(canTransitionPaymentState('ST-01', 'ST-02'), true);
    assert.equal(canTransitionPaymentState('ST-02', 'ST-03'), true);
    assert.equal(canTransitionPaymentState('ST-01', 'ST-03'), false);
    assert.equal(canTransitionPaymentState('ST-03', 'ST-06'), false);
    assert.equal(canTransitionPaymentState('ST-07', 'ST-03'), false);
    assert.equal(PAYMENT_RAIL_STATE_META['ST-03'].uiLabelEs, 'Cancelado');
    assert.equal(PAYMENT_RAIL_STATE_META['ST-06'].uiLabelEs, 'Anulado');
    assert.equal(proportionalFeeReversalCents(50_000, 100_000, 1_180), 590);
    assert.equal(proportionalFeeReversalCents(1, 3, 10), 3);
  });

  it('C2: reutiliza effectiveAnnualRatePct, tope BCRP y estados de cuota', () => {
    const tea = effectiveAnnualRatePct(10_000, [3_517, 3_517, 3_516], 14);
    assert.ok(tea !== null && Math.abs(tea - 101.8) <= 0.5, `unexpected TEA: ${tea}`);
    assert.equal(exceedsBcrpTeaCap(tea!), false);
    assert.equal(exceedsBcrpTeaCap(114.7), true);
    assert.equal(canTransitionInstallmentStatus('PENDIENTE', 'PAGADA'), true);
    assert.equal(canTransitionInstallmentStatus('PAGADA', 'PENDIENTE'), false);
    assert.equal(canTransitionInstallmentStatus('VENCIDA', 'REPROGRAMADA'), true);
  });

  it('C3: límites de identity_level, permisos por rol y política OTP', () => {
    assert.equal(IDENTITY_LEVEL_LIMITS[0].per_tx_cents, 0);
    assert.equal(IDENTITY_LEVEL_LIMITS[0].credit_eligible, false);
    assert.equal(IDENTITY_LEVEL_LIMITS[1].per_tx_cents, 100_000);
    assert.equal(IDENTITY_LEVEL_LIMITS[1].credit_eligible, false);
    assert.equal(IDENTITY_LEVEL_LIMITS[2].per_tx_cents, 500_000);
    assert.equal(IDENTITY_LEVEL_LIMITS[2].credit_eligible, true);
    assert.equal(hasPermission('CASHIER', 'POS_CHARGE'), true);
    assert.equal(hasPermission('CASHIER', 'SETTLEMENT_ACCOUNT_WRITE'), false);
    assert.equal(hasPermission('OWNER', 'ADMIN_OFFICE'), false);
    assert.equal(hasPermission('OPERATOR', 'ADMIN_OFFICE'), true);
    assert.equal(DEFAULT_OTP_POLICY.ttl_seconds, 600);
    assert.equal(DEFAULT_OTP_POLICY.max_verify_attempts, 5);
  });

  it('C4: eventos monetarios siempre enrutan a ledger, auditoría y conciliación', () => {
    for (const ev of ['charge_paid', 'charge_refunded', 'settlement_confirmed'] as const) {
      assert.ok(DEFAULT_EVENT_DESTINATIONS[ev].includes('LEDGER'));
      assert.ok(DEFAULT_EVENT_DESTINATIONS[ev].includes('AUDIT_WORM'));
      assert.ok(DEFAULT_EVENT_DESTINATIONS[ev].includes('RECONCILIATION'));
    }
    assert.ok(DEFAULT_EVENT_DESTINATIONS.usage_quota_consumed.includes('COST_TRACKER'));
  });

  it('C5: fakes deterministas, idempotentes y sin red (paridad exacta con Rust)', async () => {
    const gw = new FakePaymentGateway();
    const req = {
      merchant_id: 'mer_test_01',
      link_id: 'lnk_001',
      amount_cents: 100_000,
      currency: 'PEN' as const,
      concept: 'Venta prueba',
      pos_label: 'Caja 1',
      expires_at: '2027-01-02T00:00:00Z',
      idempotency_key: 'idem_001',
    };
    const c1 = await gw.createCharge(req);
    const c2 = await gw.createCharge({ ...req, amount_cents: 500_000 });
    assert.equal(c1.gateway_ref, c2.gateway_ref);
    assert.equal(c2.amount_cents, 100_000);
    assert.equal(c2.fee_base_cents, 1_000);
    assert.equal(c2.fee_igv_cents, 180);
    assert.equal(c2.net_cents, 98_820);
    assert.equal(c2.amount_cents - c2.fee_base_cents - c2.fee_igv_cents, c2.net_cents);

    const ev = {
      event_id: 'evt_001',
      gateway: 'fake',
      event_type: 'ticket.paid' as const,
      gateway_ref: c1.gateway_ref,
      amount_cents: 100_000,
      occurred_at: '2026-12-31T00:01:00Z',
      signature_valid: true,
      idempotency_key: 'evt_001',
    };
    assert.equal(await gw.applyWebhookEvent(ev), true);
    assert.equal(await gw.applyWebhookEvent(ev), false);

    const refund = await gw.refund({
      gateway_ref: c1.gateway_ref,
      amount_cents: 50_000,
      reason: 'Parcial',
      idempotency_key: 'ref_001',
    });
    assert.equal(refund.reversed_fee_cents, 590);
    const refundReplay = await gw.refund({
      gateway_ref: c1.gateway_ref,
      amount_cents: 50_000,
      reason: 'Parcial',
      idempotency_key: 'ref_001',
    });
    assert.equal(refundReplay.refund_id, refund.refund_id);
    await assert.rejects(
      () =>
        gw.applyWebhookEvent({
          ...ev,
          event_id: 'evt_bad_amount',
          event_type: 'settlement.completed',
          amount_cents: 999,
          idempotency_key: 'evt_bad_amount',
        }),
      /no coincide/
    );

    await gw.applyWebhookEvent({
      ...ev,
      event_id: 'evt_002',
      event_type: 'settlement.completed',
      occurred_at: '2026-12-31T00:06:00Z',
      idempotency_key: 'evt_002',
    });
    const stl = await gw.getSettlement(c1.gateway_ref);
    assert.equal(stl.net_cents, 98_820);
    assert.equal(stl.evidence_source, 'SANDBOX_SIMULATED');

    const scoring = new FakeCreditScoring();
    await assert.rejects(
      () =>
        scoring.score({
          merchant_id: 'mer_1',
          identity_level: 1,
          ruc_verified: true,
          validated_sales_90d_cents: 500_000,
          on_time_installments: 3,
          overdue_installments: 0,
          account_age_days: 90,
        }),
      /Nivel 2/
    );
    const decision = await scoring.score({
      merchant_id: 'mer_2',
      identity_level: 2,
      ruc_verified: true,
      validated_sales_90d_cents: 500_000,
      on_time_installments: 3,
      overdue_installments: 0,
      account_age_days: 90,
    });
    assert.equal(decision.score, 590);
    assert.equal(decision.approved_level, 2);
    assert.equal(decision.simulated, true);
  });
});
