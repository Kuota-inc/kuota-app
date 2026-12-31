# CONTRATOS — Fase 1 (`C1`–`C5`)

> **Rama:** `stream/1-contratos` (base `main` @ `a2f91ac`)  
> **Implementaciones canónicas:**  
> - Rust (`#![forbid(unsafe_code)]`, compatible `wasm32`): `kuota-rs/crates/kuota-core/src/contracts/{mod,payments,credit,identity,events,fakes}.rs`  
> - TypeScript (paridad 1:1): `backend/src/contracts/{index,payments,credit,identity,events,fakes}.ts`  
> **Regla de dinero:** todos los montos monetarios son **céntimos enteros** (`i64` en Rust, enteros JS en TS), moneda exclusiva `PEN`.  
> **Migraciones:** no se crean `.sql` vacíos en Fase 1 porque `backend/src/db/migrate.ts` valida el checksum SHA-256 y `backend/test/platform.test.ts` fija la lista exacta; los rangos `0070`–`0159` quedan reservados en [PROPIEDAD-DE-ARCHIVOS.md](PROPIEDAD-DE-ARCHIVOS.md) (`0160` congelada por `B-02`, `0161+` libre).

---

## C1 — Riel de pagos (`PaymentGateway` + `ST-01..ST-07`)

- **Nombre:** `PaymentGateway`, `PaymentRailState`, `PaymentWebhookEvent`, `SettlementRecord`.
- **Forma del dato:**
  - `PaymentRailState` (fuente: `docs/auditoria-archify/04-estados-y-riel-de-pagos.md`):
    - `ST-01` (`ACTIVE`, UI `Pendiente de pago`) → `{ST-02, ST-04, ST-05, ST-06}`
    - `ST-02` (`PAID` sin `settled_at`, UI `Por confirmar`) → `{ST-03}`
    - `ST-03` (`PAID` con `settled_at`, UI `Cancelado` / saldado) — **terminal**
    - `ST-04` (`EXPIRED`, UI `Vencido`) — **terminal**
    - `ST-05` (`FAILED`, UI `Fallido`) — **terminal**
    - `ST-06` (`CANCELLED`, UI `Anulado`) — **terminal**
    - `ST-07` (`AKUOTAS_PENDING`, UI `Por cobrar`, aislado del riel de pagos)
  - Operaciones: `create_charge(ChargeRequest) -> ChargeResult`, `get_status(gateway_ref) -> ChargeStatus`, `refund(RefundRequest) -> RefundResult`, `get_settlement(gateway_ref) -> SettlementRecord`.
  - Webhooks: `PaymentWebhookEvent` (`event_id`, `gateway`, `event_type`, `gateway_ref`, `amount_cents`, `occurred_at`, `signature_valid`, `idempotency_key`). Deduplicación obligatoria por `event_id`.
  - Reversión parcial de comisión: `proportional_fee_reversal_cents` en aritmética entera (`i128` / `BigInt`, piso).
  - Evidencia de liquidación: `GATEWAY_360_PAY` | `BANK_STATEMENT` | `SANDBOX_SIMULATED`. En producción nunca se transita a `ST-03` solo por paso del tiempo.
- **Quién lo produce:** adaptadores del riel (`FakePaymentGateway` en tests/demo; futuro adaptador real 360 Pay en S1 cuando se levante `B-01`).
- **Quién lo consume:** S1 (riel/reembolsos/disputas), S2 (enganche/recaudación cuando haya gateway real), S4 (conciliación/avisos), S7 (calendario de abono), S10 (tests de paridad).
- **Errores posibles:** `SANDBOX_BLOCKED_IN_PRODUCTION`, `PAYMENT_GATEWAY_REQUIRED`, `PAY360_UNAVAILABLE`, `INVALID_AMOUNT`, `INVALID_CURRENCY`, `INVALID_STATE_TRANSITION`, `DUPLICATE_EVENT`, `INVALID_SIGNATURE`, `NOT_FOUND`, `REFUND_EXCEEDS_AMOUNT`.
- **Qué NO cubre:** firma contractual ni credenciales productivas de 360 Pay (`B-01`, `JUZ-128`), calendario bancario de feriados (`FND-05`, corresponde a S7), ni cambio de tarifas (`1 % + IGV`, mín. `S/ 4.50 + IGV`).
- **Hallazgo preexistente documentado (NO modificado por Regla 9):** `kuota-core/src/pricing.rs` declara `BASIC = 7900` (`S/ 79`) y `PRO = 12900` (`S/ 129`) igual que `features-tracker.json`, mientras `backend/src/security/pricing.ts` declara `BASIC = 8000` (`S/ 80`) y `PRO = 12000` (`S/ 120`). Requiere confirmación del dueño antes de unificar.

---

## C2 — Crédito aKuotas! (`CreditScoring` + TEA/TCEA + tope BCRP)

- **Nombre:** `CreditLine`, `CreditPurchase`, `Installment`, `InstallmentStatus`, `CreditSimulationInput/Output`, `ScoringInput/Decision`, `CreditScoring`.
- **Forma del dato:**
  - Constantes reutilizadas sin modificación desde `backend/src/routes/credit.routes.ts`: `FLAT_INTEREST_BPS = 550` (`5.50 %`), `BCRP_TEA_CAP_BPS = 11_468` (`114.68 %`), `DEFAULT_PERIOD_DAYS = 14`, `MAX_PURCHASE_CENTS = 100_000_000`, `MAX_INSTALLMENTS = 12`.
  - TEA/TCEA: `backend/src/contracts/credit.ts` re-exporta `effectiveAnnualRatePct` e `INTEREST_RATE` de `credit.routes.ts`; `kuota-core/src/contracts/credit.rs` aporta `effective_annual_rate_pct` (bisección 200 iteraciones, anualización `365/period_days`, 1 decimal). Único uso permitido de `f64`: exponenciación de tasa, nunca montos.
  - `InstallmentStatus`: `PENDIENTE` → `{PAGADA, VENCIDA, REPROGRAMADA}`, `VENCIDA` → `{PAGADA, REPROGRAMADA}`, `REPROGRAMADA` → `{PAGADA, VENCIDA}`, `PAGADA` terminal.
  - `CreditScoring`: `score(ScoringInput) -> ScoringDecision` (`300..=900`, `identity_level == 2` obligatorio).
- **Quién lo produce:** S2 (motor aKuotas!), C5 (`FakeCreditScoring`), `credit.routes.ts` (Express).
- **Quién lo consume:** S2, S3 (cobranza/mora/reprogramación), S5 (flujo Comprar UX y hoja resumen TEA/TCEA), S8 (eventos de crédito), S10 (tests de paridad).
- **Errores posibles:** `IDENTITY_LEVEL_2_REQUIRED`, `PAYMENT_GATEWAY_REQUIRED`, `TEA_CAP_EXCEEDED`, `AMOUNT_INVALID`, `INSTALLMENTS_INVALID`, `INSUFFICIENT_LINE`, `INVALID_STATE_TRANSITION`, `FEATURE_OFF`.
- **Qué NO cubre (PENDIENTE DE DECISIÓN):**
  - Regulación y lanzamiento aKuotas! (`JUZ-129`, UIF Res. SBS 650-2024, SPLAFT).
  - Escala de cuota inicial por nivel (`JUZ-22`), cantidad de cuotas `3` vs «2 de 4» (`JUZ-24`), frecuencia semanal/quincenal/mensual (`JUZ-25`), texto «sin intereses» vs interés implícito (`JUZ-26`), criterio de ascenso a Nivel 2 (`JUZ-27`).
  - Cobro real de cuotas o desembolsos (bloqueado por `PAYMENT_GATEWAY_REQUIRED` hasta conectar banco/360 Pay).

---

## C3 — Identidad, roles y multi-tenant

- **Nombre:** `IdentityLevel`, `IdentityTierLimits`, `ProfileKind`, `DelegatedRole`, `Permission`, `SessionPolicy`, `Person`, `Branch`, `CashierTerminal`, `DelegatedUser`, `OtpPolicy`, `RlsTenantContext`.
- **Forma del dato:**
  - `IdentityLevel` (`0/1/2`, alineado con `docs/IDENTIDAD-NIVELES.md` y `0160_v5_26_launch_mode.sql`):
    - Nivel `0`: `0` / `0` / `0` cobros, sin crédito.
    - Nivel `1`: `S/ 1,000` (`100_000`) por tx, `S/ 3,000` (`300_000`) diario, `50` cobros/día, step-up sobre `S/ 500`, sin crédito.
    - Nivel `2`: `S/ 5,000` (`500_000`) por tx, `S/ 20,000` (`2_000_000`) diario, `200` cobros/día, step-up sobre `S/ 2,000`, crédito elegible.
  - `DelegatedRole` / `Permission`: `OWNER` (todo salvo `ADMIN_OFFICE`), `ADMIN` (POS/catálogo/reembolsos/equipo), `SUPERVISOR` (POS/catálogo/reembolsos), `CASHIER` (`POS_CHARGE`, `POS_VIEW_SALES`), `OPERATOR` (`ADMIN_OFFICE`).
  - `SessionPolicy`: `MONO_DEVICE_OWNER` (titular, revoca otros dispositivos) vs `MULTI_POS_DELEGATED` (cajas con `pos_label`, no revoca al titular — `FND-01`).
  - `DEFAULT_OTP_POLICY`: `ttl_seconds = 600`, `max_verify_attempts = 5`, `resend_cooldown_seconds = 60`, `max_per_phone_hour = 5`, `max_per_phone_day = 10`, `global_daily_cap = 2000`.
  - `RlsTenantContext`: `{ tenant_id, profile_kind, actor_id, role }` para `SET LOCAL app.current_tenant_id = ...` (`FND-02`).
- **Quién lo produce:** S6 (`auth`, `compat_auth`, `limits`, migraciones RLS `0120-0129`).
- **Quién lo consume:** todos los streams (`S1`–`S10`), `office`, portales y políticas RLS.
- **Errores posibles:** `IDENTITY_LEVEL_REQUIRED`, `IDENTITY_LEVEL_2_REQUIRED`, `PHONE_NOT_VERIFIED`, `OTP_LOCKED`, `OTP_DELIVERY_FAILED`, `BIOMETRIC_NOT_AVAILABLE`, `FORBIDDEN`, `SESSION_REVOKED`.
- **Qué NO cubre (PENDIENTE DE DECISIÓN):**
  - **Modelo de proveedores de S4 (`JUZ-86`):** mantener perfil unificado Comercio/Proveedor o restaurar pantallas separadas.
  - **Acceso a pestañas demo de `kuota-web` (`B-05`):** login real de operador o retirarlas del build público.
  - Implementación de Play Integrity en servidor, biometría EC P-256 real y persistencia Postgres de `phone_otps`/`otp_send_log` (van en S6).

---

## C4 — Eventos y analítica

- **Nombre:** `DomainEventName`, `EventDestination`, `DomainEventPayload`, `DomainEvent`.
- **Forma del dato:**
  - 15 eventos tipados (`sale_recorded`, `sale_voided`, `charge_created`, `charge_paid`, `charge_refunded`, `charge_disputed`, `settlement_confirmed`, `credit_purchase_approved`, `installment_due`, `installment_paid`, `installment_overdue`, `installment_rescheduled`, `merchant_activated`, `provider_activated`, `usage_quota_consumed`).
  - Payload discriminado (`kind`: `sale` | `charge` | `settlement` | `credit` | `activation` | `usage_quota`). Todos los montos en céntimos enteros (`PEN`); costos externos en `cost_usd_micros` enteros.
  - Destinos por defecto: `LEDGER`, `AUDIT_WORM`, `ANALYTICS_OFFICE`, `GROWTH_CRM`, `NOTIFICATIONS`, `RECONCILIATION`, `COST_TRACKER`. Todo evento monetario (`charge_paid`, `charge_refunded`, `settlement_confirmed`) enruta obligatoriamente a `LEDGER`, `AUDIT_WORM` y `RECONCILIATION`.
- **Quién lo produce:** S1, S2, S3, S4, S6, S7.
- **Quién lo consume:** S8 (`office.rs`, `growth.rs`, `opsPage.routes.ts`, `/internal/costs`), auditoría WORM y notificaciones.
- **Errores posibles:** sin errores de red en el contrato; los consumidores validan idempotencia por `event_id`/`idempotency_key`.
- **Qué NO cubre:** cola de transporte (outbox/DLQ va en S1), retención/anonimización Ley 29733, ni dashboard UI.

---

## C5 — Fakes deterministas (`FakePaymentGateway`, `FakeCreditScoring`)

- **Nombre:** `FakePaymentGateway` (C1) y `FakeCreditScoring` (C2).
- **Forma del dato:**
  - `FakePaymentGateway`: estado en memoria (`BTreeMap`/`Map` + `BTreeSet`/`Set`), sin red, sin reloj de sistema (`created_at` y `processed_at` fijos), idempotente por `idempotency_key` en `create_charge` y por `event_id` en `apply_webhook_event`, aplica `compute_fees`/`computeFees` exacto (enteros), valida transiciones `ST-01..ST-07` y `refund <= amount_cents`. Marca siempre `simulated: true` y `evidence_source: SANDBOX_SIMULATED`.
  - `FakeCreditScoring`: exige `identity_level >= 2`, puntúa deterministamente en `300..=900` con enteros y devuelve `simulated: true`, `model_version: "fake-v1"`.
- **Quién lo produce:** `kuota-core::contracts::fakes` y `backend/src/contracts/fakes.ts`.
- **Quién lo consume:** tests unitarios/E2E de S1, S2, S3, S4, S10 y entornos demo fuera de producción.
- **Errores posibles:** mismos códigos de error de C1 (`PaymentGatewayError`) y C2 (`CreditError`).
- **Qué NO cubre (PENDIENTE DE DECISIÓN):**
  - **S9 (Bsale):** no se incluye `FakeBsale` porque `merchantErp.service.ts` tiene `0` mocks y `0` referencias a Bsale en todo el repositorio. Su alcance depende de decisión del dueño.
  - Prohibido activar `FakePaymentGateway` o `FakeCreditScoring` como pasarela productiva de dinero real.
