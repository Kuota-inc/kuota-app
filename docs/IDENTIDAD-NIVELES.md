# Identidad en Dos Niveles · Kuota Modo Lanzamiento

Este documento define los niveles de verificación de identidad (`identity_level`) aplicados a `merchant_profiles` y `provider_profiles`, los controles técnicos que los respaldan y los límites operativos vigentes para el lanzamiento en producción con comercios reales.

## 1. Tabla de niveles y límites

| Nivel | Identificador (`identity_level`) | Tier (`security/limits.ts`) | Requisitos mínimos verificados | Límite por operación | Límite diario | Crédito / Línea Kuota |
|---|---|---|---|---|---|---|
| **Nivel 0** | `0` | `UNVERIFIED` | Registro sin verificar (solo alta inicial) | **S/ 0.00** (no cobra) | **S/ 0.00** (0 cobros) | **No habilitado** |
| **Nivel 1** | `1` | `BASIC` | DNI validado en RENIEC + OCR del documento + selfie con anti-spoof pasivo + consentimiento expreso Ley N.° 29733 | **S/ 1,000.00** (`100_000` céntimos) | **S/ 3,000.00** (`300_000` céntimos) | **No habilitado** |
| **Nivel 2** | `2` | `EXTENDED` | Didit con prueba de vida (liveness) aprobada + RUC validado + titularidad de la cuenta de abono (CCI) | **S/ 5,000.00** (`500_000` céntimos) | **S/ 20,000.00** (`2_000_000` céntimos) | **Habilitado** (cuando `KUOTA_FEATURE_CREDIT=1`) |

## 2. Límite honesto del Nivel 1

El nivel 1 no prueba que la persona esté viva frente a la cámara. Una foto del DNI puede superarlo. Por eso el nivel 1 no puede pedir crédito ni cobrar por encima de los topes básicos.

## 3. Reglas de asignación y migración (backfill)

1. **Columna canónica:** `identity_level SMALLINT NOT NULL DEFAULT 0 CHECK (identity_level IN (0, 1, 2))` en `public.merchant_profiles` y `public.provider_profiles` (migración `0160_v5_26_launch_mode.sql`).
2. **Backfill determinístico:** al aplicar la migración `0160`, los registros existentes se mapean así:
   - `kyc_status IN ('APPROVED', 'VERIFIED')` → `identity_level = 2`
   - `kyc_status IN ('IN_PROGRESS', 'IN_REVIEW')` → `identity_level = 1`
   - Resto (`PENDING`, `REJECTED`, `NULL`) → `identity_level = 0`
3. **Fuente única para límites:** `tierOf()` y `checkLinkLimits()` en `backend/src/security/limits.ts` leen exclusivamente `identity_level`, jamás `kyc_status`.
4. **Barrera de crédito:** `backend/src/routes/credit.routes.ts` exige `identity_level === 2` en `GET /api/v1/credit/line` y `POST /api/v1/credit/purchases` (`403 IDENTITY_LEVEL_2_REQUIRED`).
5. **Promoción automática:**
   - **0 → 1:** al completar la entrega de DNI + OCR + selfie con consentimiento biométrico Ley N.° 29733 y validación RENIEC en `/api/v1/merchants/me/kyc/documents`.
   - **1 → 2:** al contar simultáneamente con prueba de vida Didit aprobada (`kyc_status = 'APPROVED'`), RUC validado (`ruc_verified = TRUE`) y cuenta de abono registrada (`settlement_account_masked IS NOT NULL`).
