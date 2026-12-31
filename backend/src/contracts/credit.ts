/**
 * Contrato C2 — Crédito aKuotas!: línea, compra financiada, cuotas, TEA/TCEA, tope BCRP y scoring.
 * Reutiliza `effectiveAnnualRatePct` e `INTEREST_RATE` de `backend/src/routes/credit.routes.ts`.
 * Paridad 1:1 con `kuota-rs/crates/kuota-core/src/contracts/credit.rs`.
 * Reglas comerciales (`JUZ-22`, `JUZ-24`, `JUZ-25`, `JUZ-26`, `JUZ-27`, `JUZ-129`): PENDIENTE DE DECISIÓN.
 */

export { effectiveAnnualRatePct, INTEREST_RATE } from '../routes/credit.routes.js';

export const FLAT_INTEREST_BPS = 550;
export const BCRP_TEA_CAP_BPS = 11_468;
export const DEFAULT_PERIOD_DAYS = 14;
export const MAX_PURCHASE_CENTS = 100_000_000;
export const MAX_INSTALLMENTS = 12;

export type InstallmentStatus = 'PENDIENTE' | 'PAGADA' | 'VENCIDA' | 'REPROGRAMADA';

const VALID_INSTALLMENT_TRANSITIONS: Record<InstallmentStatus, ReadonlyArray<InstallmentStatus>> = {
  PENDIENTE: ['PAGADA', 'VENCIDA', 'REPROGRAMADA'],
  PAGADA: [],
  VENCIDA: ['PAGADA', 'REPROGRAMADA'],
  REPROGRAMADA: ['PAGADA', 'VENCIDA'],
};

export function canTransitionInstallmentStatus(
  from: InstallmentStatus,
  to: InstallmentStatus
): boolean {
  return VALID_INSTALLMENT_TRANSITIONS[from].includes(to);
}

export interface CreditLine {
  id: string;
  merchant_id: string;
  status: string;
  level: number;
  level_name: string;
  total_limit_cents: number;
  used_cents: number;
  available_cents: number;
  down_payment_pct: number;
  consecutive_on_time: number;
}

export interface Installment {
  id: string;
  purchase_id: string;
  number: number;
  due_date: string;
  amount_cents: number;
  status: InstallmentStatus;
  paid_at: string | null;
  rescheduled_from: string | null;
}

export interface CreditPurchase {
  id: string;
  merchant_id: string;
  provider_id: string;
  total_cents: number;
  down_payment_cents: number;
  down_payment_pct: number;
  financed_cents: number;
  interest_cents: number;
  total_repayment_cents: number;
  installments_count: number;
  period_days: number;
  tea_bps: number | null;
  tcea_bps: number | null;
  status: string;
  idempotency_key: string;
  schedule: Installment[];
  created_at: string;
}

export interface CreditSimulationInput {
  purchase_cents: number;
  down_payment_pct: number;
  installments_count: number;
  period_days: number;
  flat_interest_bps: number;
}

export interface CreditSimulationOutput {
  purchase_cents: number;
  down_payment_cents: number;
  financed_cents: number;
  interest_cents: number;
  total_repayment_cents: number;
  installment_amounts_cents: number[];
  tea_pct_tenths: number | null;
  tcea_pct_tenths: number | null;
  within_bcrp_cap: boolean;
}

export interface ScoringInput {
  merchant_id: string;
  identity_level: number;
  ruc_verified: boolean;
  validated_sales_90d_cents: number;
  on_time_installments: number;
  overdue_installments: number;
  account_age_days: number;
}

export interface ScoringDecision {
  merchant_id: string;
  score: number;
  approved_level: number;
  suggested_limit_cents: number;
  max_down_payment_pct: number;
  model_version: string;
  simulated: boolean;
}

export type CreditErrorCode =
  | 'IDENTITY_LEVEL_2_REQUIRED'
  | 'PAYMENT_GATEWAY_REQUIRED'
  | 'TEA_CAP_EXCEEDED'
  | 'AMOUNT_INVALID'
  | 'INSTALLMENTS_INVALID'
  | 'INSUFFICIENT_LINE'
  | 'INVALID_STATE_TRANSITION'
  | 'FEATURE_OFF';

export class CreditError extends Error {
  constructor(
    public readonly code: CreditErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'CreditError';
  }
}

export interface CreditScoring {
  score(input: ScoringInput): Promise<ScoringDecision>;
}

export function exceedsBcrpTeaCap(teaPct: number): boolean {
  return teaPct * 100 > BCRP_TEA_CAP_BPS;
}
