//! Contrato C3 — Identidad, niveles (`0/1/2`), perfiles, roles delegados, cajas/sucursal, sesiones y RLS.
//!
//! Alineado con `docs/IDENTIDAD-NIVELES.md`, `backend/src/security/limits.ts` y `0160_v5_26_launch_mode.sql`.
//! **PENDIENTE DE DECISIÓN:**
//! - Modelo de proveedores **S4** (modelo unificado actual vs pantallas separadas `JUZ-86`).
//! - Acceso a pestañas demo de `kuota-web` (`B-05`: login operador vs retirar de build pública).

use serde::{Deserialize, Serialize};

/// Nivel de identidad verificado (`identity_level SMALLINT CHECK IN (0, 1, 2)`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum IdentityLevel {
    Level0 = 0,
    Level1 = 1,
    Level2 = 2,
}

impl Serialize for IdentityLevel {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u8(*self as u8)
    }
}

impl<'de> Deserialize<'de> for IdentityLevel {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let v = u8::deserialize(deserializer)?;
        match v {
            0 => Ok(Self::Level0),
            1 => Ok(Self::Level1),
            2 => Ok(Self::Level2),
            _ => Err(serde::de::Error::custom(format!(
                "invalid identity_level {v}: expected 0, 1 or 2"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct IdentityTierLimits {
    pub per_tx_cents: i64,
    pub daily_cents: i64,
    pub daily_count: u32,
    pub step_up_over_cents: i64,
    pub credit_eligible: bool,
}

impl IdentityLevel {
    pub const fn from_u8(raw: u8) -> Self {
        match raw {
            2.. => Self::Level2,
            1 => Self::Level1,
            0 => Self::Level0,
        }
    }

    pub const fn limits(self) -> IdentityTierLimits {
        match self {
            Self::Level0 => IdentityTierLimits {
                per_tx_cents: 0,
                daily_cents: 0,
                daily_count: 0,
                step_up_over_cents: 0,
                credit_eligible: false,
            },
            Self::Level1 => IdentityTierLimits {
                per_tx_cents: 100_000,
                daily_cents: 300_000,
                daily_count: 50,
                step_up_over_cents: 50_000,
                credit_eligible: false,
            },
            Self::Level2 => IdentityTierLimits {
                per_tx_cents: 500_000,
                daily_cents: 2_000_000,
                daily_count: 200,
                step_up_over_cents: 200_000,
                credit_eligible: true,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ProfileKind {
    Merchant,
    Provider,
    Buyer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DelegatedRole {
    Owner,
    Admin,
    Supervisor,
    Cashier,
    Operator,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Permission {
    PosCharge,
    PosViewSales,
    CatalogWrite,
    RefundIssue,
    SettlementAccountWrite,
    TeamManage,
    CreditRequest,
    AdminOffice,
}

impl DelegatedRole {
    pub const fn has_permission(self, perm: Permission) -> bool {
        match self {
            Self::Owner => !matches!(perm, Permission::AdminOffice),
            Self::Admin => matches!(
                perm,
                Permission::PosCharge
                    | Permission::PosViewSales
                    | Permission::CatalogWrite
                    | Permission::RefundIssue
                    | Permission::TeamManage
            ),
            Self::Supervisor => matches!(
                perm,
                Permission::PosCharge
                    | Permission::PosViewSales
                    | Permission::CatalogWrite
                    | Permission::RefundIssue
            ),
            Self::Cashier => matches!(perm, Permission::PosCharge | Permission::PosViewSales),
            Self::Operator => matches!(perm, Permission::AdminOffice),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SessionPolicy {
    /// Titular (Comercio / Proveedor / Comprador): sesión única por cuenta (revoca otros dispositivos).
    MonoDeviceOwner,
    /// Terminal delegada de caja (`pos_label`): no revoca la sesión del titular (`FND-01`).
    MultiPosDelegated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Person {
    pub id: String,
    pub phone: String,
    pub doc_type: String,
    pub doc_number_masked: String,
    pub profiles: Vec<ProfileKind>,
    pub identity_level: IdentityLevel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Branch {
    pub id: String,
    pub merchant_id: String,
    pub name: String,
    pub district: String,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CashierTerminal {
    pub id: String,
    pub merchant_id: String,
    pub branch_id: String,
    pub pos_label: String,
    pub device_id: String,
    pub active: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegatedUser {
    pub id: String,
    pub merchant_id: String,
    pub branch_id: Option<String>,
    pub display_name: String,
    pub phone: String,
    pub role: DelegatedRole,
    pub session_policy: SessionPolicy,
    pub active: bool,
}

/// Política OTP canónica alineada con `0160_v5_26_launch_mode.sql` y S0-sec2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct OtpPolicy {
    pub ttl_seconds: u32,
    pub max_verify_attempts: u8,
    pub resend_cooldown_seconds: u32,
    pub max_per_phone_hour: u32,
    pub max_per_phone_day: u32,
    pub global_daily_cap: u32,
}

pub const DEFAULT_OTP_POLICY: OtpPolicy = OtpPolicy {
    ttl_seconds: 600,
    max_verify_attempts: 5,
    resend_cooldown_seconds: 60,
    max_per_phone_hour: 5,
    max_per_phone_day: 10,
    global_daily_cap: 2000,
};

/// Contexto para políticas PostgreSQL RLS (`FND-02`): `SET LOCAL app.current_tenant_id = ...`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RlsTenantContext {
    pub tenant_id: String,
    pub profile_kind: ProfileKind,
    pub actor_id: String,
    pub role: DelegatedRole,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum IdentityErrorCode {
    IdentityLevelRequired,
    #[serde(rename = "IDENTITY_LEVEL_2_REQUIRED")]
    IdentityLevel2Required,
    PhoneNotVerified,
    OtpLocked,
    OtpDeliveryFailed,
    BiometricNotAvailable,
    Forbidden,
    SessionRevoked,
}

impl IdentityErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::IdentityLevelRequired => "IDENTITY_LEVEL_REQUIRED",
            Self::IdentityLevel2Required => "IDENTITY_LEVEL_2_REQUIRED",
            Self::PhoneNotVerified => "PHONE_NOT_VERIFIED",
            Self::OtpLocked => "OTP_LOCKED",
            Self::OtpDeliveryFailed => "OTP_DELIVERY_FAILED",
            Self::BiometricNotAvailable => "BIOMETRIC_NOT_AVAILABLE",
            Self::Forbidden => "FORBIDDEN",
            Self::SessionRevoked => "SESSION_REVOKED",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_level_limits_match_launch_spec() {
        assert_eq!(IdentityLevel::Level0.limits().per_tx_cents, 0);
        assert!(!IdentityLevel::Level0.limits().credit_eligible);
        assert_eq!(IdentityLevel::Level1.limits().per_tx_cents, 100_000);
        assert_eq!(IdentityLevel::Level1.limits().daily_cents, 300_000);
        assert!(!IdentityLevel::Level1.limits().credit_eligible);
        assert_eq!(IdentityLevel::Level2.limits().per_tx_cents, 500_000);
        assert_eq!(IdentityLevel::Level2.limits().daily_cents, 2_000_000);
        assert!(IdentityLevel::Level2.limits().credit_eligible);
    }

    #[test]
    fn delegated_role_permissions_isolate_cashiers_and_operators() {
        assert!(DelegatedRole::Cashier.has_permission(Permission::PosCharge));
        assert!(DelegatedRole::Cashier.has_permission(Permission::PosViewSales));
        assert!(!DelegatedRole::Cashier.has_permission(Permission::SettlementAccountWrite));
        assert!(!DelegatedRole::Cashier.has_permission(Permission::RefundIssue));
        assert!(!DelegatedRole::Cashier.has_permission(Permission::CreditRequest));
        assert!(DelegatedRole::Owner.has_permission(Permission::SettlementAccountWrite));
        assert!(!DelegatedRole::Owner.has_permission(Permission::AdminOffice));
        assert!(DelegatedRole::Operator.has_permission(Permission::AdminOffice));
        assert!(!DelegatedRole::Operator.has_permission(Permission::PosCharge));
    }
}
