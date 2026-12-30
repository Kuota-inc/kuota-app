# Identidad en dos niveles y límites de operación

Kuota separa la verificación de identidad de comercios y proveedores en una columna explícita `identity_level` (`0`, `1` o `2`) en `merchant_profiles` y `provider_profiles`. Los límites de cobro (`backend/src/security/limits.ts`) y la elegibilidad de crédito (`backend/src/routes/credit.routes.ts`) leen exclusivamente `identity_level` y nunca dependen solo de `kyc_status`.

## Aviso de límite honesto

> El nivel 1 no prueba que la persona esté viva frente a la cámara. Una foto del DNI puede superarlo. Por eso el nivel 1 no puede pedir crédito ni cobrar por encima de los topes básicos.

## Niveles y requisitos

| Nivel | Nombre | Requisitos obligatorios | Tope por operación | Tope diario | Cobros/día | Crédito |
| --- | --- | --- | --- | --- | --- | --- |
| **0** | Sin verificar (`UNVERIFIED`) | Registro inicial sin verificación | S/ 0.00 (no cobra) | S/ 0.00 | 0 | No |
| **1** | Básico (`BASIC`) | DNI validado en RENIEC + OCR del documento + selfie con anti-spoof pasivo + consentimiento Ley N.° 29733 | S/ 1,000.00 (`100_000` céntimos) | S/ 3,000.00 (`300_000` céntimos) | 50 | No |
| **2** | Ampliado (`EXTENDED`) | Didit con prueba de vida aprobada + RUC validado en SUNAT + titularidad de cuenta de abono (CCI) verificada | S/ 5,000.00 (`500_000` céntimos) | S/ 20,000.00 (`2_000_000` céntimos) | 200 | Sí (cuando `KUOTA_FEATURE_CREDIT=1`) |

## Migración y backfill (`0071_identity_level.sql`)

Al aplicar la migración `0071_identity_level.sql` sobre cuentas preexistentes:

- `kyc_status = 'APPROVED'` → `identity_level = 2`
- `kyc_status = 'IN_PROGRESS'` → `identity_level = 1`
- Cualquier otro estado (`PENDING`, `REJECTED`, `IN_REVIEW`, `NULL`) → `identity_level = 0`

## Controles técnicos aplicados

1. `backend/src/security/limits.ts`: `tierOf` lee `identity_level` (0 → `UNVERIFIED`, 1 → `BASIC`, 2 → `EXTENDED`). `checkLinkLimits` bloquea el Nivel 0 con `403 IDENTITY_LEVEL_REQUIRED`.
2. `backend/src/routes/credit.routes.ts`: `POST /api/v1/credit/purchases` exige `identity_level = 2` y responde `403 IDENTITY_LEVEL_2_REQUIRED` a cualquier comercio Nivel 0 o Nivel 1.
3. `backend/src/services/identityLevel.service.ts`: ninguna autoverificación documental puede escalar a Nivel 2; el Nivel 2 requiere convergencia de Didit aprobado + RUC verificado + cuenta de abono registrada.
