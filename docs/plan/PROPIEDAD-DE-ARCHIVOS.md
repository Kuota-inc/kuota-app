# Propiedad de Archivos y Rangos de Migración

Actualizado en **Fase 1** (`stream/1-contratos`, base `main` @ `a2f91ac`).
Regla: **un archivo, un dueño** por ola. Si dos streams necesitan el mismo archivo, el dueño lo implementa y el otro solicita el cambio vía `docs/plan/CONTRATOS.md`.

## Migraciones reservadas (NO colisionar)

| Rango | Dueño | Estado |
| --- | --- | --- |
| `0001`–`0069` | Histórico aplicado (con colisión preexistente `0065` y hueco `0067` en Express) | Congelado |
| `0070`–`0079` | **S1** Riel de pagos | Reservado (libre) |
| `0080`–`0089` | **S2** Crédito aKuotas! | Reservado (libre) |
| `0090`–`0099` | **S3** Cobranza | Reservado (libre) |
| `0100`–`0109` | **S4** Proveedor | Reservado (libre) |
| `0110`–`0119` | **S5** Comprar al crédito (UX) | Reservado (libre) |
| `0120`–`0129` | **S6** Multi-caja, roles y RLS | Reservado (libre) |
| `0130`–`0139` | **S7** Liquidación y calendario bancario | Reservado (libre) |
| `0140`–`0149` | **S8** Analítica y eventos | Reservado (libre) |
| `0150`–`0159` | **S9** Integración Bsale (`PENDIENTE DE DECISIÓN`) | Reservado (libre) |
| `0160` | Modo Lanzamiento (`0160_v5_26_launch_mode.sql`) | Aplicada y congelada (`B-02`) |
| `0161+` | Nuevas migraciones fuera de S1–S9 | Libre |

> En **Fase 1** no se crean archivos `.sql` vacíos porque `backend/src/db/migrate.ts` valida el checksum SHA-256 de cada migración aplicada y `backend/test/platform.test.ts` verifica el listado exacto de migraciones. Cada stream crea sus archivos `.sql` en **ambas** carpetas (`kuota-rs/migrations/` y `backend/migrations/`) dentro de su rango reservado.

## Propiedad por fase / stream

| Stream | Archivos reservados | Contratos |
| --- | --- | --- |
| **Fase 1 (Contratos)** | `docs/plan/CONTRATOS.md`, `docs/plan/PROPIEDAD-DE-ARCHIVOS.md`, `kuota-rs/crates/kuota-core/src/contracts/**`, `kuota-rs/crates/kuota-core/src/lib.rs`, `backend/src/contracts/**`, `backend/test/contracts.test.ts` | C1–C5 |
| **S1 Riel** | `kuota-rs/crates/kuota-server/src/routes/payments.rs`, `.../reconciliation.rs`, `backend/src/routes/webhook.routes.ts`, `backend/src/routes/paymentLink.routes.ts`, `backend/src/routes/reconciliation.routes.ts`, `backend/src/integrations/pay360.ts` | C1, C5 |
| **S2 Crédito** | `kuota-rs/crates/kuota-server/src/routes/credit*`, `backend/src/routes/credit.routes.ts`, `backend/src/services/scoring.service.ts` | C1, C2, C5 |
| **S3 Cobranza** | nuevo `kuota-rs/crates/kuota-server/src/routes/collections.rs` + servicio nuevo, servicio nuevo en `backend/src/services/` | C2 |
| **S4 Proveedor** | `kuota-rs/crates/kuota-server/src/routes/provider*`, `backend/src/routes/provider.routes.ts`, `backend/src/routes/providerPayments.routes.ts` (`PENDIENTE DE DECISIÓN` sobre modelo UI) | C1 |
| **S5 Comprar (UX)** | `frontend/src/screens/v3/Phase4HubScreen.tsx`, `frontend/src/screens/dashboard/KuotearModal.tsx` y pantallas del flujo comprar | C2 |
| **S6 Multi-caja y roles** | `kuota-rs/migrations/`, `backend/migrations/`, `backend/src/security/*`, `kuota-rs/crates/kuota-server/src/routes/auth.rs`, `.../compat_auth.rs`, `.../db.rs`, `.../security.rs` | C3 |
| **S7 Liquidación** | `kuota-rs/crates/kuota-core/src/pricing.rs` y módulo nuevo de calendario bancario, `backend/src/security/pricing.ts` | C1 |
| **S8 Analítica** | `kuota-rs/crates/kuota-server/src/routes/office.rs`, `.../growth.rs`, `backend/src/routes/opsPage.routes.ts`, `backend/src/routes/internal.routes.ts` | C4 |
| **S9 Bsale** | `backend/src/services/merchantErp.service.ts` y adaptador nuevo (`PENDIENTE DE DECISIÓN`) | C5 |
| **S10 Tests de contrato** | `backend/test/`, `kuota-rs/crates/kuota-server/tests/` | C1–C4 |
