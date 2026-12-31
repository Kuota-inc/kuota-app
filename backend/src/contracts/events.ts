/**
 * Contrato C4 — Catálogo de eventos de dominio y analítica.
 * Paridad 1:1 con `kuota-rs/crates/kuota-core/src/contracts/events.rs`.
 */

export type DomainEventName =
  | 'sale_recorded'
  | 'sale_voided'
  | 'charge_created'
  | 'charge_paid'
  | 'charge_refunded'
  | 'charge_disputed'
  | 'settlement_confirmed'
  | 'credit_purchase_approved'
  | 'installment_due'
  | 'installment_paid'
  | 'installment_overdue'
  | 'installment_rescheduled'
  | 'merchant_activated'
  | 'provider_activated'
  | 'usage_quota_consumed';

export type EventDestination =
  | 'LEDGER'
  | 'AUDIT_WORM'
  | 'ANALYTICS_OFFICE'
  | 'GROWTH_CRM'
  | 'NOTIFICATIONS'
  | 'RECONCILIATION'
  | 'COST_TRACKER';

export type DomainEventPayload =
  | { kind: 'sale'; sale_id: string; source: string; amount_cents: number; pos_label?: string | null }
  | {
      kind: 'charge';
      link_id: string;
      gateway_ref: string | null;
      amount_cents: number;
      fee_cents: number;
      rail_state: string;
    }
  | {
      kind: 'settlement';
      settlement_id: string;
      gateway_ref: string;
      gross_cents: number;
      fee_cents: number;
      net_cents: number;
      evidence_source: string;
    }
  | {
      kind: 'credit';
      purchase_id: string;
      installment_id?: string | null;
      amount_cents: number;
      installment_status?: string | null;
    }
  | { kind: 'activation'; profile_kind: string; identity_level: number; plan_id: string }
  | { kind: 'usage_quota'; service: string; day: string; delta_count: number; cost_usd_micros: number };

export interface DomainEvent {
  event_id: string;
  event_name: DomainEventName;
  tenant_id: string;
  actor_id: string;
  currency: 'PEN';
  source_service: string;
  destinations: EventDestination[];
  occurred_at: string;
  idempotency_key: string;
  payload: DomainEventPayload;
}

export const DEFAULT_EVENT_DESTINATIONS: Record<DomainEventName, ReadonlyArray<EventDestination>> = {
  sale_recorded: ['AUDIT_WORM', 'ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  sale_voided: ['AUDIT_WORM', 'ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  charge_created: ['AUDIT_WORM', 'ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  charge_paid: ['LEDGER', 'AUDIT_WORM', 'ANALYTICS_OFFICE', 'RECONCILIATION', 'NOTIFICATIONS'],
  charge_refunded: ['LEDGER', 'AUDIT_WORM', 'ANALYTICS_OFFICE', 'RECONCILIATION', 'NOTIFICATIONS'],
  charge_disputed: ['AUDIT_WORM', 'ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  settlement_confirmed: ['LEDGER', 'AUDIT_WORM', 'ANALYTICS_OFFICE', 'RECONCILIATION', 'NOTIFICATIONS'],
  credit_purchase_approved: ['LEDGER', 'AUDIT_WORM', 'ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  installment_due: ['ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  installment_paid: ['LEDGER', 'AUDIT_WORM', 'ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  installment_overdue: ['ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  installment_rescheduled: ['LEDGER', 'AUDIT_WORM', 'ANALYTICS_OFFICE', 'NOTIFICATIONS'],
  merchant_activated: ['ANALYTICS_OFFICE', 'GROWTH_CRM'],
  provider_activated: ['ANALYTICS_OFFICE', 'GROWTH_CRM'],
  usage_quota_consumed: ['COST_TRACKER', 'ANALYTICS_OFFICE'],
};
