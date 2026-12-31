# GAP-MAP — Kuota (`v5.25.0`, `versionCode 51`, base `998313e`)

> Consolidado de Fase 0 (solo lectura) en rama `stream/0-fase0-inventario`.
> Fuentes: [CATALOGO-ENDPOINTS.md](CATALOGO-ENDPOINTS.md), [ESQUEMA-Y-MIGRACIONES.md](ESQUEMA-Y-MIGRACIONES.md), [PANTALLAS-Y-FLUJOS.md](PANTALLAS-Y-FLUJOS.md), [DEUDA-TECNICA.md](DEUDA-TECNICA.md), [BACKLOG-CLASIFICADO.csv](BACKLOG-CLASIFICADO.csv), [BLOQUEOS.md](BLOQUEOS.md), `docs/auditoria-archify/04-estados-y-riel-de-pagos.md`, `05-registro-hallazgos.md`, `08-verificacion-automatica.md` y `features-tracker.json`.

### Cifras reales verificadas en el repo (vs guía inicial)
- **Express (`backend/`):** `460` rutas canónicas (`465` en el cruce con aliases) · `69` migraciones (`0001`–`0064`, `0065_expense_tags_note`, `0066`, `0068`, `0069`, `0160`) · `254/254` tests verdes.
- **Rust (`kuota-rs/`):** `6` crates (`#![forbid(unsafe_code)]` en `5/6`, FFI solo en `kuota-android-jni`) · `352` registros en `mod.rs` (`341` handlers únicos; `306` activos + `11` `feature_off` = `317` en prod) · `70` migraciones (`0001`–`0069`, `0160`) · `40/40` tests verdes.
- **Frontend / Android:** `25` pantallas en `frontend/src/screens/**` (`1` huérfana: `KuotearModal.tsx`; `0` `ProviderHomeScreen`) · `18` archivos `.kt` · `oxlint --deny-warnings`: `0` warnings / `0` errores.
- **Cruce de rutas:** `280` en ambos (`>110` divergentes) · `61` solo Rust · `185` solo Express.
- **Linear (`Juzaki` / `Kuota`):** `64` issues abiertos (+ `7` en proyectos hermanos = `71`).
- **`features-tracker.json`:** `29` features (`26` Producción, `2` En progreso: `FT-016`, `FT-018`; `1` Planificado: `FT-017`).

---

## 1. Resumen

- **27 huecos de código** (incluye hallazgos P0 de seguridad/paridad en Rust no listados antes).
- **8 huecos de diseño/UX y copy honesto**.
- **10 bloqueados por legal, negocio o credenciales externas**.
- **Total trazado:** `45` huecos (`G-01..G-27`, `D-01..D-08`, `L-01..L-10`).

> **Tres correcciones estructurales frente al plan inicial:**
> 1. **Bsale (S9):** no existen mocks de Bsale en `merchantErp.service.ts` (`0` ocurrencias en todo el repo). Confirmar antes de Fase 2 si S9 se descarta, se replantea como adaptador nuevo o cede su espacio a hardening Rust.
> 2. **Panel de Proveedor (S4):** `frontend/src/screens/provider/` y `ProviderHomeScreen.tsx` ya no existen en este commit; los endpoints `/providers/*` (`22` rutas) solo viven en Express.
> 3. **Superficie Rust en producción:** se encontraron brechas P0 activas o latentes en `kuota-rs` (8 rutas `biometric_stub_ok` sin auth, rutas `office`/`studio`/`growth`/`contenido`/`cx`/`archify` sin auth, `GET /public/complaints` con PII, `boletas/{id}/pdf` XSS sin auth, `dev/settle-pending` montado en prod, colisión de migración `0065` y split-brain en 5 tablas sin prefijo).

---

## 2. Tabla de huecos

| id | descripción | módulo | archivos | depende de | stream propuesto | riesgo |
| --- | --- | --- | --- | --- | --- | --- |
| G-01 | `POST /api/v1/webhooks/360pay` y `POST /api/v1/merchants/me/pay360/enroll` ausentes en Rust; `POST /payment-links` sin idempotencia/antifraude/live 360 Pay; falta SSR `GET /pay/:code` | Riel de pagos | `kuota-rs/crates/kuota-server/src/routes/payments.rs`, `compat_v3_pos_agent_buyer.rs`, `backend/src/routes/{webhook,paymentLink,payPage}.routes.ts` | C1, C5 | S1 | **Alto** |
| G-02 | **PARCIAL (PR #73 S0-sec2):** `payment-links/bulk` e `issue` ya respetan `sandbox_blocked` (`503`). **Falta:** `sandbox_blocked` en `GET /pay/order/{order_id}`, `POST /payment-links/{id}/sync-360pay`, `POST /sandbox/openpay/pay`, y HTTP `503` en `/health/deep` | Riel / Sandbox | `kuota-rs/crates/kuota-server/src/routes/{store,compat_v3_pos_agent_buyer,health}.rs` | C1 | S1 | **Alto** |
| G-03 | **PARCIAL (PR #72 S0-sec + PR #73 S0-sec2):** `POST /api/v1/dev/settle-pending` ya responde `404` en prod; `refund`/`dispute` exigen sesión y responden `501` honesto; `sync-360pay` no miente `synced: true`. **Falta:** implementación real con `PaymentGateway`/DB en `reminders`/`refund`/`dispute` y quitar float en `paymentLink.routes.ts:615` | Riel / Disputas | `kuota-rs/crates/kuota-server/src/routes/{mod,compat_v3_pos_agent_buyer}.rs`, `backend/src/routes/paymentLink.routes.ts` | C1, C5 | S1 | **Alto** |
| G-04 | `backend/src/integrations/pay360.ts:52-63` usa `Math.round` decimal (`0.01`/`0.18`) en vez de `security/pricing.ts` (`Math.ceil` bps enteros); posible divergencia de 1 céntimo | Pricing / Riel | `backend/src/integrations/pay360.ts`, `backend/src/security/pricing.ts` | C1 | S1 | **Medio** |
| G-05 | Motor de crédito aKuotas! y BNPL en Rust son stubs estáticos (`simulate_credit` diverge: `28%` TEA sin interés vs Express `5.5%` plano / ~`102%` TEA); falta gate `IDENTITY_LEVEL_2_REQUIRED` en Rust y gateway/scoring detrás de interfaz `Fake*` (`JUZ-14`, `JUZ-52`, `JUZ-106`, `JUZ-129`) | Crédito | `kuota-rs/crates/kuota-server/src/routes/{mod,compat_v3_pos_agent_buyer}.rs`, `backend/src/routes/credit.routes.ts`, `backend/src/services/scoring.service.ts` | C1, C2, C5, L-03, L-05 | S2 | **Alto** |
| G-06 | Cobranza (recordatorios, mora, reprogramación, cartera, avisos al comercio) inexistente (`JUZ-63`) | Cobranza | nuevo `kuota-rs/crates/kuota-server/src/routes/collections.rs`, nuevo servicio en `backend/src/services/` | C2, S2, L-03 | S3 | **Medio** |
| G-07 | Módulo Proveedores (`22` rutas en Express) ausente en Rust y sin pantallas de proveedor en `frontend/src/screens/`; pendientes `JUZ-46`, `JUZ-97`, `JUZ-107` y estados unificados de conciliación | Proveedor | `backend/src/routes/{provider,providerPayments}.routes.ts`, rutas Rust nuevas, UI proveedor | C1, S1, S7 | S4 | **Medio** |
| G-08 | Flujo Comprar al crédito sin entrada QR (`JUZ-103`), pantalla de monto estilo Yape (`JUZ-104`), espera 60 s (`JUZ-106`) ni hoja resumen TEA/TCEA (`JUZ-108`); `KuotearModal.tsx` huérfana | Comprar UX | `frontend/src/screens/v3/Phase4HubScreen.tsx`, `frontend/src/screens/dashboard/KuotearModal.tsx` | C2, S2, L-05 | S5 | **Medio** |
| G-09 | **PARCIAL (PR #72 S0-sec):** `contacts/lookup`, `agent/conversations/{id}` (filtrado por `merchant_id`) y `boletas/{id}/pdf` (HTML escapado) ya exigen sesión; biometría responde `503` en prod. **Falta:** `verify_integrity` con Play Integrity real en servidor, biometría EC P-256 real, 6 rutas escritura mapeadas a lectura/no-op (`sales/ocr`, `store/me/pause`, `buyer/logout`, `limits/pending`, `my-supplier`, `notifications/seen`) y `PUT store/me` sin `persist_doc` | Seguridad / Auth | `kuota-rs/crates/kuota-server/src/routes/{mod,compat_auth,compat_merchant_v2,compat_v3_pos_agent_buyer}.rs` | C3 | S6 | **Alto** |
| G-10 | **PARCIAL (PR #72 S0-sec + PR #73 S0-sec2):** `admin_gate` aplicado a Studio/Growth/Contenido/Office/CX/Archify y `GET /public/complaints`; `agent/simulate-inbound` responde `404` en prod; tomas de cuenta en onboarding y `buyer/register` cerradas. **Falta:** firma en webhooks `cx/livekit/webhook` y `cx/sip/event` (módulo apagado en prod), decidir login operador vs retirar pestañas demo Leptos (`B-05`) | Portales / Admin | `kuota-rs/crates/kuota-server/src/routes/{office,studio,growth,contenido,cx,archify,landing,whatsapp}.rs` | C3, C4 | S6 / S8 | **Medio** |
| G-11 | **PARCIAL (PR #73 S0-sec2):** OTP ya exige verificación en prod, vence a 10 min, 5 intentos, 60 s espera, 5/h por celular, comparación constante y recuperación de un solo uso que cierra sesiones previas. **Falta:** persistir en Postgres (`phone_otps`/`otp_send_log`), tope 10/día y global `2000/día`, `usage_counters` y `GET /api/v1/internal/costs` (hoy sigue en RAM de 1 réplica) | Auth / Costos | `kuota-rs/crates/kuota-server/src/routes/compat_auth.rs`, `backend/src/services/{otpGuard,usageCaps}.service.ts`, `backend/src/routes/internal.routes.ts` | C3, C4 | S6 / S8 | **Alto** |
| G-12 | `identity_level` (B-04) sin portar a Rust (0 referencias en `kuota-server/src`); faltan gates Nivel 0/1/2 en límites de cobro y crédito | Identidad | `kuota-rs/crates/kuota-server/src/routes/{payments,kyc,compat_auth,compat_merchant_v2}.rs`, `backend/src/security/limits.ts` | C3 | S6 | **Alto** |
| G-13 | Multi-cajero, roles y RLS (FND-01, FND-02, FND-06, `JUZ-78`): sesión mono-dispositivo revoca otras cajas; `0` RLS en Postgres; `payments.audit_anchors` sin trigger `BEFORE TRUNCATE`; `0062` hace `GRANT` al rol inexistente `kuota_app`; `0068` otorga `public.didit_session_log` a `kuota_core_rw` (rompe `0047`) | Roles / DB | `kuota-rs/migrations/`, `backend/migrations/`, `backend/src/security/*`, `kuota-rs/crates/kuota-server/src/routes/auth.rs` | C3 | S6 | **Alto** |
| G-14 | **PARCIAL (PR #73 S0-sec2):** migrador Rust (`db.rs`) ya ejecuta cada archivo + registro en `schema_migrations` de forma atómica bajo `pg_advisory_xact_lock`. **Falta:** resolver colisión `0065` (`kuota_rust_documents` vs `expense_tags_note`, `0067` ausente en Express), 5 tablas sin prefijo post-`0002` (`payments` vs `public`), `didit_session_log` duplicada, hash distinto por comentarios en `0160`, validación de checksum en Rust y `docker-compose.yml` montando `../backend/migrations` | Migraciones / DB | `kuota-rs/migrations/`, `backend/migrations/`, `kuota-rs/crates/kuota-server/src/{db,config,state}.rs`, `kuota-rs/docker-compose.yml` | — | S6 | **Alto** |
| G-15 | `PaymentLinkScreen.tsx:296-303,532` suma 48 h **calendario** pero muestra `48 h hábiles`; falta calendario bancario BCRP / feriados en `kuota-core/src/pricing.rs` y Express (FND-05) | Liquidación | `kuota-rs/crates/kuota-core/src/pricing.rs`, `frontend/src/screens/dashboard/PaymentLinkScreen.tsx`, `backend/src/security/pricing.ts` | C1, L-06 | S7 | **Medio** |
| G-16 | Eventos y analítica de activación, TPV, take rate y recurrencia (`JUZ-64`) sin contrato unificado; `office.rs` y `growth.rs` no persisten métricas de eventos reales | Analítica | `kuota-rs/crates/kuota-server/src/routes/{office,growth}.rs`, `backend/src/routes/opsPage.routes.ts` | C4, S1, S2 | S8 | **Medio** |
| G-17 | **Reevaluar S9 (Bsale):** `merchantErp.service.ts` tiene `0` mocks y `0` referencias a Bsale (`JUZ-81`). Definir si S9 implementa un adaptador nuevo desde cero con `FakeBsale` o se archiva | Integración ERP | `backend/src/services/merchantErp.service.ts` | C5, L-08 | S9 (confirmar alcance) | **Bajo** |
| G-18 | Suite de paridad de contrato Rust ↔ Express (S10) inexistente | Testing | `backend/test/`, `kuota-rs/crates/kuota-server/tests/` | C1–C4, S1–S8 | S10 | **Medio** |
| G-19 | Rutas legales y Libro de Reclamaciones rotos en Rust: `POST /api/v1/complaints` y `/reclamaciones` ausentes (Rust solo tiene `/public/complaints` y `/landing/libro-de-reclamaciones`); faltan `/legal/transferencias-internacionales`, `/legal/rnpdp`, `/legal/eliminar-cuenta` | Legal / Cumplimiento | `kuota-rs/crates/kuota-server/src/routes/{mod,landing}.rs`, `frontend/src/components/{ComplaintsBookModal,LegalDocumentModal}.tsx` | C3 | S6 | **Alto** |
| G-20 | **PARCIAL (PR #73 S0-sec2):** webhook de WhatsApp ya no cae al comercio demo en producción. **Falta:** CORS con lista de orígenes (`lib.rs:21-24`), CSP sin `'unsafe-inline'` (`security.rs:107`), `426 APP_UPDATE_REQUIRED` y rate-limit distribuido (Redis) | Seguridad infra | `kuota-rs/crates/kuota-server/src/{lib,security,routes/whatsapp}.rs` | C3 | S6 | **Medio** |
| G-21 | Checkout público de tienda y Caja en Vivo ausentes en Rust (`/store/public/:slug/orders*`, `directory`, `agent-manifest.json`, `collections*`, `products/bulk`, `inventory/bulk`, `analytics`, `/caja/:token`, `/public/cashier/:token/{feed,stream}`) | Tienda / POS | `backend/src/routes/{store,cashierPage}.routes.ts`, `kuota-rs/crates/kuota-server/src/routes/store.rs` | C1, C3 | Post-S10 | **Medio** |
| G-22 | MCP/UCP/OAuth 2.1 incompletos en Rust (`3` tools `2025-03-26` sin OAuth/GET/DELETE vs `28` tools `2025-06-18` + `16` `/api/v1/ucp/*` + `17` OAuth 2.1 en Express; `tools_count: 7` incorrecto) | Protocolos IA | `kuota-rs/crates/kuota-server/src/routes/mcp.rs`, `backend/src/routes/{agentProtocol,mcpOAuth}.routes.ts` | C3 | Post-S10 | **Medio** |
| G-23 | `36` endpoints `/api/v1/internal/*` de Express casi ausentes en Rust (`risk/*`, `disputes`, `payout-events`, `ruc-reviews`, `deletions`, `ops/db-stats`, `ops/errors`, `audit/anchor`, `sessions/revoke`, `features/:name`, `reconciliation/run`, `reminders/dispatch`) | Backoffice Ops | `backend/src/routes/internal.routes.ts`, `kuota-rs/crates/kuota-server/src/routes/office.rs` | C1, C3, C4 | S1 / S6 / S8 | **Medio** |
| G-24 | Stubs no-op/hardcoded restantes en Rust (~26 rutas `buyer_simple_ok`/`buyer_empty_list`, `agent_takeover_or_msg`, `agent_payments`, `quick_connect` fijo `849201`, `agent_brain_test` sin Gemini, `upload_store_media` eco base64, `notifications/inbox`, `payment_limits`, `payment_devices`, `push-token` `fcm_configured:true`, `remind_receivable`, `geo_*` fijo La Victoria, `boleta` stub) | Paridad API | `kuota-rs/crates/kuota-server/src/routes/{compat_auth,compat_merchant_v2,compat_v3_pos_agent_buyer}.rs` | C1–C4 | Post-S10 / S6 | **Medio** |
| G-25 | Riesgos residuales `float` en montos fuera de `pricing`: `kuota-core/{notification,reconciliation}.rs` (`parse::<f64> * 100`), `sunatBilling.ts` (`/ 1.18`), `credit.routes.ts` (`0.055`), `phase4.routes.ts` (`0.05`, `0.25`), `cashback.service.ts`, IGV divergente Express (`Math.round(x - x/1.18)`) vs Rust (`(x * 18) / 118`), `kuota-web` views | Dinero entero | `kuota-rs/crates/kuota-core/src/{notification,reconciliation}.rs`, `backend/src/{integrations/sunatBilling.ts,routes/credit.routes.ts,routes/phase4.routes.ts,services/cashback.service.ts}` | C1, C2 | S1 / S2 / S7 | **Medio** |
| G-26 | Rutas auth/utilidades extras ausentes en Rust (`/auth/freeze`, `/auth/pin/status`, `/auth/sessions/{relink,studio-logout}`, `DELETE devices/push-token`, `sync/version`, `score`, `ops/health`, `payment-links/pos-points`) | Auth / Ops | `backend/src/routes/{security/session,security/pinRecovery,dailyCloseAndPush,merchant,merchantV2,paymentLink}.routes.ts` | C3, C4 | S6 / S8 | **Bajo** |
| G-27 | `KuotaRustPlugin.kt` no tiene llamadores en `frontend/src/` (`0` imports TS; solo `KuotaNotificationService.kt:378` usa `KuotaRustBridge`); tests Android plantilla sin adaptar (`Example*Test.java`) | Android JNI | `frontend/android/app/src/main/java/pe/kuota/app/KuotaRustPlugin.kt`, `androidTest/`, `test/` | — | Post-S10 | **Bajo** |
| D-01 | `SalesScreen.tsx:91` muestra `SIMULADA_SANDBOX` como `"Emitida"`, ocultando comprobantes simulados | UX honesto | `frontend/src/screens/dashboard/SalesScreen.tsx` | — | S5 / S1 | **Alta** |
| D-02 | `KuotearModal.tsx:160` afirma `"acreditación al instante"` (pantalla huérfana) | Copy / UX | `frontend/src/screens/dashboard/KuotearModal.tsx` | C2 | S5 | **Alta** |
| D-03 | `Phase4HubScreen.tsx:865` muestra `"TCEA real (sin comisiones)"` con fallback `tcea_pct ?? tea_pct ?? 0`; `:967` afirma `3.5% - 1% = 2.5%` vs `market_pos_pct: 3.44` en Rust | Copy / Legal | `frontend/src/screens/v3/Phase4HubScreen.tsx` | C2, L-03 | S5 | **Alta** |
| D-04 | Copy de comisión inconsistente (`1%` vs `1% + IGV` vs `1% · mín. S/ 4.50 + IGV`) en 6 pantallas (FND-04) | Copy / UX | `WelcomeScreen`, `WelcomeIntroStory`, `HomeScreen`, `ProfileScreen`, `CobrosFlow`, `FormalizationFlow` | C1 | S5 / S1 | **Media** |
| D-05 | Copy de plazo (`48 h` vs `48 h hábiles`) y estados (`"Cancelado"` vs `"Anulado"`, `"Pendiente"` vs `"Por confirmar"`, `"anular pendientes cancelados"` en `AgentScreen:857`, `"boleta automática"` vs comentario en `AgentScreen:2`) | Copy / UX | `HomeScreen`, `ProfileScreen`, `CobrosFlow`, `SalesScreen`, `AgentScreen` | C1 | S4 / S5 / S7 | **Media** |
| D-06 | Diseños abiertos en Linear: `JUZ-12`, `JUZ-23`, `JUZ-29`, `JUZ-35`, `JUZ-36`, `JUZ-39`, `JUZ-40`, `JUZ-45`, `JUZ-102`, `JUZ-104`, `JUZ-105` | Diseño | `frontend/src/screens/**` | C1, C2 | S1 / S4 / S5 | **Medio** |
| D-07 | Alcance de diseño por validar: `JUZ-86` (frontend separado proveedores), `JUZ-69`, `JUZ-83`, `JUZ-84` | Diseño | — | Decisión dueño | S4 / Post-S10 | **Bajo** |
| D-08 | `JUZ-115`: panel visual Multi-POS con generador imprimible de QRs por sede/caja (`pos_label`) en Kuota Studio | Diseño Studio | `kuota-studio` / `frontend/` | C3 | S6 | **Bajo** |
| L-01 | `B-01` / `JUZ-128` / `FT-016`: contrato y credenciales productivas 360 Pay + rol «Aceptador de Pagos» (Circular BCRP 0026-2026) | Legal / Creds | — | Dueño / 360 Pay | FUERA-CODIGO | **Crítico** |
| L-02 | `JUZ-127` / `JUZ-130`: constituir `KUOTA S.A.C.`, RUC, Pacto de Socios + Cesión de IP + Advisor (bloquea datos legales en `kuota.pro`) | Legal | — | Dueño / Abogado | FUERA-CODIGO | **Crítico** |
| L-03 | `JUZ-129` / `FT-017` / `JUZ-57` / `JUZ-58`: lanzamiento aKuotas! — tasa única, Registro UIF (Res. SBS 650-2024), SPLAFT, TCEA, marco regulatorio | Legal | — | Dueño / SBS-UIF | FUERA-CODIGO | **Crítico** |
| L-04 | `B-03`: cargar `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET` y plantilla `kuota_otp_auth` en Railway | Credenciales | — | Dueño / Meta | FUERA-CODIGO | **Crítico** |
| L-05 | Decisiones comerciales aKuotas!: `JUZ-22` (cuota inicial), `JUZ-24` (3 cuotas vs «2 de 4»), `JUZ-25` (frecuencia), `JUZ-26` (9.98% interés vs «sin intereses»), `JUZ-27` (ascenso Nivel 2) | Negocio | — | Dueño | FUERA-CODIGO | **Alto** |
| L-06 | `FND-05`: confirmación escrita con 360 Pay sobre 48 h hábiles vs calendario y evento de liquidación (`settlement.completed` vs API/SFTP) | Contrato | — | 360 Pay | FUERA-CODIGO | **Alto** |
| L-07 | `JUZ-60`: revisión de permisos y política de Google Play (`NotificationListenerService`) | Legal / Tienda | — | Google Play | FUERA-CODIGO | **Medio** |
| L-08 | Credenciales externas opcionales: Nubefact OSE (`COMPROBANTE_INTERNO`), Decolecta (`KUOTA_RENIEC_API_TOKEN`), `DIDIT_WEBHOOK_SECRET`, LiveKit prod (`JUZ-123`), Bsale (`JUZ-81`), Twilio SMS | Credenciales | — | Proveedores ext. | FUERA-CODIGO | **Medio** |
| L-09 | Validación comercial / GTM fuera de código: `JUZ-88`, `JUZ-89`, `JUZ-90`, `JUZ-92`, `JUZ-101` (`FT-018`), `JUZ-124`, `JUZ-121` | Crecimiento | — | Equipo GTM | FUERA-CODIGO | **Bajo** |
| L-10 | `JUZ-91`: financiamiento según ingresos (explícitamente fuera de alcance actual) | Futuro | — | Dueño | FUERA-S1-S10 | **Bajo** |

---

## 3. Contratos que hay que crear antes de implementar (lista cerrada)

Se definirán en **Fase 1**, en serie, documentados en `docs/plan/CONTRATOS.md` (tipos + esquemas + migraciones vacías reservadas):

1. **C1 — Riel de pagos:** Trait/interface `PaymentGateway` (`createCharge`, `getStatus`, `refund`, `getSettlement`), estados `ST-01..ST-07` (`docs/auditoria-archify/04-estados-y-riel-de-pagos.md`), máquina de estados explícita, payloads de webhook HMAC, idempotencia por `event_id`, errores canónicos (`SANDBOX_BLOCKED_IN_PRODUCTION`, `PAYMENT_GATEWAY_REQUIRED`, `PAY360_UNAVAILABLE`), y regla de aritmética entera en céntimos.
2. **C2 — Crédito aKuotas!:** Estructuras de línea, compra financiada, cronograma de cuotas, cálculo TEA/TCEA (reutilizando `effectiveAnnualRatePct` de `credit.routes.ts` en `kuota-core`), tope BCRP, estados de cuota (`pendiente`, `pagada`, `vencida`, `reprogramada`), trait/interface `CreditScoring`, y barrera `IDENTITY_LEVEL_2_REQUIRED`.
3. **C3 — Identidad, roles y multi-tenant:** Persona, perfiles (Comercio, Proveedor, Comprador), `identity_level` (0/1/2), usuarios delegados / cajeros / sucursal (`pos_label`), permisos por rol, reglas de sesión (compatibles con multi-cajero sin degradar mono-dispositivo del dueño), contrato OTP/PIN (`phone_otps`, `otp_send_log`), biometría EC P-256, contrato RLS (`app.current_tenant_id`), y tabla canónica de rutas legales/reclamaciones.
4. **C4 — Eventos y analítica:** Catálogo de eventos de dominio (venta, cobro, reembolso, disputa, cuota, liquidación, activación, uso `usage_counters` / costos) con nombre, payload en céntimos enteros, emisor y consumidor (`office`, `growth`, `/internal/costs`).
5. **C5 — Fakes deterministas:** Implementaciones `FakePaymentGateway` y `FakeCreditScoring` en memoria/BD de prueba, deterministas, sin red, activables por configuración de test/demo. *(Sin `FakeBsale` salvo que el dueño reactive S9).*

---

## 4. Lo que NO se va a tocar y por qué

- **Frontend pulido de Kuota App (`frontend/src/`, `docs/DESIGN.md`)**: protegido por `.agents/rules/rust-only.md`; prohibido reemplazar pantallas o introducir pestañas de debug.
- **Precios, comisiones, tasas y textos legales**: `1 % + IGV`, mín. `S/ 4.50 + IGV`, planes (`Freemium`, `Basic`, `Pro`), TEA/TCEA y textos de cumplimiento son decisiones del dueño (`JUZ-22/24/25/26/27/129`).
- **Migración `0160_v5_26_launch_mode.sql` (y `0001`–`0064`, `0066`, `0068`, `0069`)**: ya aplicadas; no se reescriben ni se reasigna `0160` (`B-02`). Los streams usan `0070`–`0159` y `0161+`.
- **`KUOTA_SANDBOX`**: permanece en `1` en desarrollo/tests y no se modifica en Railway/Vercel/Supabase (`B-01`).
- **Despliegues, variables de entorno y GitHub Releases**: prohibidos por reglas duras.
- **Submódulo sucio `scrapers/scrap-sunat`**: cambio preexistente; nunca stagear.
- **`frontend/src/demo/mock.ts`**: aislado (`0` imports desde la app); sirve solo al build de demo.
- **Código de `kuota-android-jni` salvo cambio de contrato en `kuota-core`**: FFI aislado; `#![forbid(unsafe_code)]` se mantiene en los demás crates.
- **`JUZ-91`, `JUZ-67..75`, `JUZ-83`, `JUZ-84`, `JUZ-88..90`, `JUZ-92`, `JUZ-101`, `JUZ-124`**: explícitamente fuera de alcance o no son tareas de código.
- **Refactorizaciones ajenas al stream**: lo no asignado queda documentado en `DEUDA-TECNICA.md`.

---

## 5. Bloqueos que no son de código (legal, credenciales, decisiones del dueño)

Ver detalle operativo `B-01`..`B-05` en [BLOQUEOS.md](BLOQUEOS.md):

1. **Societario / Legal (`JUZ-127`, `JUZ-130`):** constitución de `KUOTA S.A.C.`, RUC, Pacto de Socios, Cesión de IP y Advisor.
2. **Pasarela real 360 Pay y BCRP (`B-01`, `JUZ-128`, `FND-05`):** firma de contrato, credenciales productivas, dictamen sobre rol «Aceptador de Pagos» (Circular BCRP 0026-2026) y confirmación escrita del SLA `48 h` hábiles vs calendario y evento de liquidación. Mientras tanto, producción permanece en modo degradado (`503`).
3. **Regulación de crédito aKuotas! (`JUZ-129`, `JUZ-57`, `JUZ-58`):** tasa única, Registro UIF (Res. SBS 650-2024), SPLAFT, hoja resumen TCEA.
4. **Decisiones de producto de crédito (`JUZ-22`, `JUZ-24`, `JUZ-25`, `JUZ-26`, `JUZ-27`):** escala de cuota inicial, número de cuotas (3 vs «2 de 4»), frecuencia, coherencia de «sin intereses» vs 9.98 %, y regla de ascenso a Nivel 2.
5. **Credenciales Meta WhatsApp en Railway (`B-03`):** `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET` y plantilla `kuota_otp_auth`. Sin ellas, registro/recuperación OTP responden `502` y el webhook WA responde `503`.
6. **Otras credenciales externas opcionales:** Nubefact OSE (hoy `COMPROBANTE_INTERNO`), Decolecta RENIEC, `DIDIT_WEBHOOK_SECRET`, LiveKit SIP (`JUZ-123`), Bsale (`JUZ-81`), Twilio SMS.
7. **Google Play (`JUZ-60`):** validación de permisos y política de `NotificationListenerService`.
> **Actualización 2026-12-31 (post PR #72 y PR #73):** `S0-sec` (PR #72) y `S0-sec2` (PR #73) cerraron los P0 de emergencia en producción (ver `AVANCE.md` y nuevo bloqueo `B-05` en `BLOQUEOS.md`). Ningún hueco quedó 100 % cerrado aún (los 5 actualizados pasaron a **PARCIAL**); quedan pendientes de decisión del dueño el alcance de **S9 (Bsale)**, el modelo de proveedores de **S4** y `B-05` (pestañas demo Leptos).

8. **Decisiones humanas (actualizado 2026-12-31):**
   - `GAP-MAP.md` aprobado para avanzar a **Fase 1** (`stream/1-contratos`).
   - `S0-sec` (PR #72) y `S0-sec2` (PR #73) ya mergeados en `main` y desplegados en Railway.
   - **`PENDIENTE DE DECISIÓN`:** alcance de **S9 (Bsale)** (`merchantErp.service.ts` no contiene mocks de Bsale).
   - **`PENDIENTE DE DECISIÓN`:** modelo de proveedores de **S4** (modelo unificado actual vs pantallas separadas `JUZ-86`).
   - **`PENDIENTE DE DECISIÓN` (`B-05`):** login real de operador para pestañas demo de `kuota-web` o retirarlas de la build pública.
