/**
 * Contrato C3 — Identidad, niveles (0/1/2), perfiles, roles delegados, cajas/sucursal, sesiones y RLS.
 * Paridad 1:1 con `kuota-rs/crates/kuota-core/src/contracts/identity.rs`.
 * PENDIENTE DE DECISIÓN: modelo de proveedores S4 (`JUZ-86`) y pestañas demo Leptos (`B-05`).
 */

export type IdentityLevel = 0 | 1 | 2;

export interface IdentityTierLimits {
  per_tx_cents: number;
  daily_cents: number;
  daily_count: number;
  step_up_over_cents: number;
  credit_eligible: boolean;
}

export const IDENTITY_LEVEL_LIMITS: Record<IdentityLevel, IdentityTierLimits> = {
  0: { per_tx_cents: 0, daily_cents: 0, daily_count: 0, step_up_over_cents: 0, credit_eligible: false },
  1: { per_tx_cents: 100_000, daily_cents: 300_000, daily_count: 50, step_up_over_cents: 50_000, credit_eligible: false },
  2: { per_tx_cents: 500_000, daily_cents: 2_000_000, daily_count: 200, step_up_over_cents: 200_000, credit_eligible: true },
};

export type ProfileKind = 'MERCHANT' | 'PROVIDER' | 'BUYER';
export type DelegatedRole = 'OWNER' | 'ADMIN' | 'SUPERVISOR' | 'CASHIER' | 'OPERATOR';
export type Permission =
  | 'POS_CHARGE'
  | 'POS_VIEW_SALES'
  | 'CATALOG_WRITE'
  | 'REFUND_ISSUE'
  | 'SETTLEMENT_ACCOUNT_WRITE'
  | 'TEAM_MANAGE'
  | 'CREDIT_REQUEST'
  | 'ADMIN_OFFICE';

const ROLE_PERMISSIONS: Record<DelegatedRole, ReadonlyArray<Permission>> = {
  OWNER: [
    'POS_CHARGE',
    'POS_VIEW_SALES',
    'CATALOG_WRITE',
    'REFUND_ISSUE',
    'SETTLEMENT_ACCOUNT_WRITE',
    'TEAM_MANAGE',
    'CREDIT_REQUEST',
  ],
  ADMIN: ['POS_CHARGE', 'POS_VIEW_SALES', 'CATALOG_WRITE', 'REFUND_ISSUE', 'TEAM_MANAGE'],
  SUPERVISOR: ['POS_CHARGE', 'POS_VIEW_SALES', 'CATALOG_WRITE', 'REFUND_ISSUE'],
  CASHIER: ['POS_CHARGE', 'POS_VIEW_SALES'],
  OPERATOR: ['ADMIN_OFFICE'],
};

export function hasPermission(role: DelegatedRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export type SessionPolicy = 'MONO_DEVICE_OWNER' | 'MULTI_POS_DELEGATED';

export interface Person {
  id: string;
  phone: string;
  doc_type: string;
  doc_number_masked: string;
  profiles: ProfileKind[];
  identity_level: IdentityLevel;
}

export interface Branch {
  id: string;
  merchant_id: string;
  name: string;
  district: string;
  active: boolean;
}

export interface CashierTerminal {
  id: string;
  merchant_id: string;
  branch_id: string;
  pos_label: string;
  device_id: string;
  active: boolean;
  created_at: string;
}

export interface DelegatedUser {
  id: string;
  merchant_id: string;
  branch_id: string | null;
  display_name: string;
  phone: string;
  role: DelegatedRole;
  session_policy: SessionPolicy;
  active: boolean;
}

export interface OtpPolicy {
  ttl_seconds: number;
  max_verify_attempts: number;
  resend_cooldown_seconds: number;
  max_per_phone_hour: number;
  max_per_phone_day: number;
  global_daily_cap: number;
}

export const DEFAULT_OTP_POLICY: OtpPolicy = {
  ttl_seconds: 600,
  max_verify_attempts: 5,
  resend_cooldown_seconds: 60,
  max_per_phone_hour: 5,
  max_per_phone_day: 10,
  global_daily_cap: 2000,
};

export interface RlsTenantContext {
  tenant_id: string;
  profile_kind: ProfileKind;
  actor_id: string;
  role: DelegatedRole;
}

export type IdentityErrorCode =
  | 'IDENTITY_LEVEL_REQUIRED'
  | 'IDENTITY_LEVEL_2_REQUIRED'
  | 'PHONE_NOT_VERIFIED'
  | 'OTP_LOCKED'
  | 'OTP_DELIVERY_FAILED'
  | 'BIOMETRIC_NOT_AVAILABLE'
  | 'FORBIDDEN'
  | 'SESSION_REVOKED';
