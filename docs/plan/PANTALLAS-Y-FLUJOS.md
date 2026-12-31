# Inventario de Pantallas y Flujos — Kuota Android (Fase 0 · Tarea 3.3)

- **Rama / Commit base:** `stream/0-fase0-inventario` @ `998313e` (solo lectura; sin ejecutar `npm` ni `cargo`).
- **Nota de grafo:** no se usó `codebase-memory-mcp` (desactualizado del `2026-12-12`); toda la evidencia proviene de lectura directa del código fuente.
- **Resolución de `API_BASE` (`frontend/src/api/client.ts:8-22`):**
  - Web HTTPS (distinto de `localhost`/`127.0.0.1`): `${window.location.origin}/api/v1`.
  - APK nativo o desarrollo: `VITE_API_BASE` si está definido; fallback hardcoded `https://kuota-app-production.up.railway.app/api/v1`.
  - `KUOTA_STUDIO_URL`: `${API_ORIGIN || 'https://kuota-studio.vercel.app'}/studio`.
  - `frontend/src/demo/mock.ts` contiene un backend falso aislado (solo para el entrypoint de demo; no se importa desde `App.tsx`).

---

## 1. Resumen y conteos exactos

| Categoría | Cantidad | Observaciones clave |
| --- | ---: | --- |
| Archivos en `frontend/src/screens/**` | **25** | `dashboard/` (9), `onboarding/` (4), `pay/` (1), `v2/` (7), `v3/` (4). |
| Pantallas huérfanas (0 imports en `src/`) | **1** | `dashboard/KuotearModal.tsx` (crédito v1 congelado fuera de navegación). |
| Pantallas/modales fuera de `screens/` | **0 pantallas** / **45 componentes** | `components/` aloja 15+ sheets/modales de flujo secundario con llamadas API propias (`ProfileKycModal`, `ComplaintsBookModal`, `LegalDocumentModal`, `AiProductScannerModal`, `BarcodeQuickPosSheet`, `CounterModeSheet`, `DailyCloseSheet`, `ExpensesSheet`, `FiadoSheet`, `AccountingMonthlySheet`, `CustomerCrmSheet`, `ProfileBillingModals`, `ProfileTeamModal`, `ProfileNotificationsModal`, `BiometricSetupSheet`, `AppUpdateOverlay`). |
| `screens/provider/` o `ProviderHomeScreen` | **0** | No existen en este commit. Solo quedan wrappers legacy sin llamadores en `client.ts` y `payments.ts` (`/providers/*`, `/businesses/confirm`, `/kyc/requests`), más un mensaje de migración en `LoginScreen.tsx:182-188`. |
| Archivos en `frontend/src/api/` | **5** | `client.ts`, `payments.ts`, `profiles.ts`, `v2.ts`, `v3.ts`. |
| Archivos Kotlin en `frontend/android/` | **18 `.kt`** | 8 registrados como plugins Capacitor en `MainActivity.kt:24-31`, incluido `KuotaRustPlugin`. |
| Referencias a `KuotaRust*` en `frontend/src/` | **0** | La UI/TS **no invoca** `KuotaRustPlugin`. Solo `KuotaNotificationService.kt:378` llama a `KuotaRustBridge.classifyNotification(...)` desde Kotlin nativo. |
| Banderas `KUOTA_FEATURE_*` | **8** | `CX_VOICE`, `OPENPAY`, `OPENWA`, `FACE_MATCH`, `TIKTOK`, `OFFICE`, `ARCHIFY`, `CREDIT` (en prod default `0`; fuera de prod default `1`). `agentic_commerce` siempre `true`. |

### Hallazgos principales (alta prioridad)

1. **Rutas rotas en Rust (producción) vs Express:**
   - `ComplaintsBookModal.tsx:112` llama `POST /api/v1/complaints` → existe en Express (`legal.routes.ts`), **NO existe en Rust** (Rust solo monta `GET/POST /api/v1/public/complaints`). Su enlace web (`:192`) apunta a `${API_ORIGIN}/reclamaciones`, que **no existe en Rust** (solo `/landing/libro-de-reclamaciones`).
   - `LegalDocumentModal.tsx:106-111,215,237` enlaza a `/legal/transferencias-internacionales`, `/legal/rnpdp`, `/legal/eliminar-cuenta` y `kuota.pro/libro-de-reclamaciones` → existen en Express, **faltan en Rust** (Rust solo monta `/legal/privacidad`, `/legal/terminos`, `/landing/privacidad`, `/landing/terminos` y `/landing/libro-de-reclamaciones`).
   - `LoginScreen.tsx:355` espera `merchant_id`, `identity_token`, `refresh_token`, `buyer` en `POST /auth/pin/recover/otp/complete`, pero Rust (`compat_auth.rs:1543-1581`) devuelve solo `{"ok": true, "recovered": true}` → deja al usuario sin sesión (`setMerchantId(null)`).
2. **Stubs / respuestas estáticas / bypass en Rust (`compat_auth.rs`, `compat_merchant_v2.rs`, `compat_v3_pos_agent_buyer.rs`):**
   - **Biometría (`mod.rs:83-90`):** las 8 rutas `/auth/biometric/*` y `/auth/biometric-*` apuntan a `biometric_stub_ok()` → responde `{ ok: true, enrolled: true, biometricToken: ... }` sin verificar PIN, OTP ni firma EC P-256.
   - **Acciones genéricas (`buyer_simple_ok` / `buyer_empty_list`):** múltiples mutaciones de Tienda (`accept/reject/ship/deliver/fulfill`, `refunds/resolve`, `agents`, `suggest-description`, `mcp-connectors/{id}`, `revoke-all`, `search/reindex`), Agente (`meta-cloud`, `embedded-signup/exchange`, `payments/{id}/cancel`, `charge`), Comprador (`preferences`, `profile`, `avatar`, `logout`, `pin/change`, `devices`, `orders/{id}/*`, `learned-preferences`, `mandates/{id}/revoke`, `wallet/txns`, `agent/orders`) y Fase 4 (`cashback/withdraw`, `bnpl/orders*`, `credit/purchases*`, `credit/installments/*/pay`, `credit/scoring/signals`, `sandbox/openpay/pay`) devuelven `{ ok: true }` o listas vacías sin persistencia.
   - **Lecturas hardcoded en Rust:** `phase4_summary` (saldo S/ 12.50, BNPL S/ 1,500, crédito S/ 3,000, score 710), `get_cashback`, `get_network_suppliers` (1 proveedor fijo `sup_textil_01`), `get_my_supplier` (incluso en `PUT`!), `get_bnpl`, `get_credit_line`, `get_credit_levels`, `get_credit_score`, `simulate_credit` (`tea_pct: 28.0`), `get_notifications_inbox` (siempre vacío), `get_payment_limits`, `get_payment_devices` (1 dispositivo fijo `dev_current`), `get_payment_alerts` (`[]`), `listener_telemetry`, `register_push_token`/`get_push_status` (`fcm_configured: true` hardcoded), `link_reminders`/`link_refund`/`link_dispute`, `dev_settle_pending`, `agent_takeover_or_msg`, `agent_payments`, `publish_or_pause_store` (siempre `LIVE`), `store_delivery_methods`.
   - **Mapeos defectuosos en Rust `mod.rs`:** `DELETE /merchants/me/payments/limits/pending` → `get_payment_limits`; `POST /merchants/me/notifications/seen` → `mark_notification_read`; `PUT /merchants/me/network/my-supplier` → `get_my_supplier`.
3. **Bloqueos operativos (`BLOQUEOS.md`):**
   - **B-01:** En prod con `KUOTA_SANDBOX=1`, `POST /payment-links`, `/issue`, `/sync-360pay`, `/webhooks/360pay`, `/pay/*` y `/sandbox/360pay/*` devuelven `503 SANDBOX_BLOCKED_IN_PRODUCTION` (afecta `CobrosFlow`, `PaymentLinkScreen`, `PayPage`, `BuyerAgenticHome`, `BuyerNetworkView`).
   - **B-03:** En Railway (prod) no existen credenciales de Meta WhatsApp; `compat_auth.rs:248-254` responde `502 OTP_DELIVERY_FAILED` en `POST /onboarding/otp/send` y `/auth/pin/recover/otp/start` (bloquea registro comercio, registro comprador y recuperación OTP en prod). Además, el webhook de WhatsApp responde `503` sin `WHATSAPP_APP_SECRET`.
   - **B-04:** `identity_level`, topes `otp_send_log` y `usage_counters` solo existen en Express, no en Rust.
4. **Inconsistencias de copy financiero / estado honesto:**
   - `PaymentLinkScreen.tsx:296-303,532` calcula la fecha estimada sumando **48 h calendario** (`Date.now() + 48 * 3600_000`) pero la etiqueta como **`48 h hábiles`**.
   - `KuotearModal.tsx:160` afirma **`acreditación al instante`** para links de cobro (contradice 48 h).
   - `SalesScreen.tsx:91` traduce `SIMULADA_SANDBOX` → **`Emitida`**, ocultando el estado simulado de la boleta.
   - `Phase4HubScreen.tsx:865` muestra **`TCEA real (sin comisiones)`** haciendo fallback `tcea_pct ?? tea_pct ?? 0`.
   - Comisión inconsistente: `PaymentLinkScreen.tsx:459` y `LegalDocumentModal.tsx:234` especifican `1% · mín. S/ 4.50 + IGV`, mientras `WelcomeScreen.tsx:146`, `WelcomeIntroStory.tsx:89`, `HomeScreen.tsx:616`, `ProfileScreen.tsx:753` y `Phase4HubScreen.tsx:967` dicen solo `1%`, y `CobrosFlow.tsx:588` / `FormalizationFlow.tsx:403` dicen `1% + IGV` (omitiendo el mínimo S/ 4.50). Además, `Phase4HubScreen.tsx:967` afirma que `3.5% - 1% = 2.5%`, pero Rust `get_cashback` devuelve `market_pos_pct: 3.44`, `kuota_pos_pct: 1.0`, `cashback_pct: 2.5` (la resta es `2.44%`).

---

## 2. Tabla maestra de pantallas (25 archivos en `frontend/src/screens/**`)

Leyenda columna **Rust / Express**:
- `OK` = ruta existe y tiene lógica real/persistencia.
- `STUB` = ruta existe pero responde stub/mock/hardcoded o `buyer_simple_ok`/`buyer_empty_list`.
- `PARCIAL` = mezcla rutas reales y stub o incompatibilidad de payload.
- `FALTA` = ruta no existe.
- `503-SBX` = devuelve `503 SANDBOX_BLOCKED_IN_PRODUCTION` si `is_prod && KUOTA_SANDBOX=1` (B-01).
- `502-OTP` = devuelve `502 OTP_DELIVERY_FAILED` en prod sin credenciales Meta (B-03).
- `FLAG:*` = protegido por `KUOTA_FEATURE_*` → `503 FEATURE_OFF` en prod salvo env=1.

| # | Pantalla / Archivo | Flujo | Endpoints llamados (`/api/v1/...`) | Rust | Express | Feature Flag / Bloqueo | Estados sin conectar / TODO / Mock / Copy |
| -- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `onboarding/WelcomeScreen.tsx` (227 l.) | A1 Bienvenida (Comercio / Comprador) | `POST /onboarding/sessions` (solo MERCHANT; BUYER genera ID local `ses_buyer_*`). Modales: `ComplaintsBookModal` (`POST /complaints`), `LegalDocumentModal`. | OK (`sessions`) · **FALTA** (`/complaints`, `/reclamaciones`, `/legal/transferencias-internacionales`, `/legal/rnpdp`, `/legal/eliminar-cuenta`) | OK | Ninguno (legal/reclamos roto en Rust) | Si `createSession` falla, continúa en silencio con `ses_merchant_${Date.now()}`. Copy: `KuotaPay (1%)` omite `+ IGV` y mín. `S/ 4.50`. |
| 2 | `onboarding/LoginScreen.tsx` (826 l.) | A2 Login + Recuperación PIN (Didit / OTP) + Biometría | `POST /auth/sessions`, `POST /buyer/activate-from-merchant`, `POST /auth/pin/recover/start`, `POST /auth/pin/recover/complete`, `POST /auth/pin/recover/otp/start`, `POST /auth/pin/recover/otp/complete`, `/auth/biometric/login/*` (vía `biometricPin.ts`). | PARCIAL (`sessions` OK; `biometric/*` **STUB**; `recover/start|complete` bloqueado si `!sandbox`; `recover/otp/complete` **no devuelve tokens ni `merchant_id`**) | OK (`sessions`, `biometric`, `recover/*`) | **B-03** (`502-OTP` en prod); **B-04** (sin topes OTP en Rust) | Rama legacy `role === 'PROVIDER'` (`:182-188`) muestra "Esta cuenta fue migrada". Muestra `otpDevHint` si el backend envía `dev_code` (en prod Rust ya lo oculta). |
| 3 | `onboarding/CommerceOnboardingFlow.tsx` (1176 l.) | R1–R6 Registro comercio (OTP, DNI/OCR, actividad, GPS, validador, PIN) | `POST /onboarding/sessions`, `POST /onboarding/otp/send`, `POST /onboarding/otp/verify`, `GET /onboarding/reniec/:dni`, `POST /onboarding/dni/scan`, `POST /onboarding/sessions/:id/merchant-identity`, `PUT /onboarding/sessions/:id/merchant-activity`, `POST /geo/reverse`, `PUT /onboarding/sessions/:id/merchant-location`, `POST /onboarding/sessions/:id/complete` (+ `SecurityPinScreen`). | OK/PARCIAL (`otp/send` **502-OTP** en prod; `dni/scan` en subrouter 8 MB; `geo/reverse` stub fijo) | OK | **B-03** (`502-OTP`); **B-04**; `FACE_MATCH` indirecto en KYC | Mensaje honesto si no hay GPS (`:381`). Texto R5 habla de registro "automáticamente" / "capturas falsas". |
| 4 | `onboarding/SecurityPinScreen.tsx` (248 l.) | R6 Creación y confirmación de PIN (usado solo dentro de `CommerceOnboardingFlow`) | `POST /onboarding/sessions/:id/security-pin` | OK | OK | Ninguno | Lista hardcoded `WEAK_PINS` en cliente además de validación backend. |
| 5 | `dashboard/HomeScreen.tsx` (709 l.) | I1 Inicio comercio | `GET /merchants/me/v2/home` (SWR + sync SSE), `SalesGoalCard` (`PUT /merchants/me/goals`), `DailyCloseSheet`, `CounterModeSheet`. Enlace externo a `KUOTA_STUDIO_URL`. | OK (`v2/home`, `goals`, `daily-close`) | OK | Ninguno directo (no importa `usePublicFeatures`; delega a `Phase4HubScreen` / `MyProductsScreen`) | Copy `:438`: `"Por abonar en 48 h"` (no aclara hábiles vs calendario); `:616`: `"Cobra con tarjeta al 1% y emite boletas"` (omite `+ IGV` y mín. `S/ 4.50`). |
| 6 | `dashboard/SalesScreen.tsx` (1199 l.) | V1 Movimientos, V2 Detalle, V7 Boletas, L1 Liquidaciones | `GET /merchants/me/sales/summary`, `GET /merchants/me/sales`, `GET /merchants/me/sales/:id`, `POST /merchants/me/sales/:id/void`, `GET /merchants/me/sales/export`, `GET /merchants/me/sales/insights`, `GET /merchants/me/boletas`, `GET /merchants/me/boletas/:id/pdf`, `POST /merchants/me/boletas/:id/resend`, `GET /merchants/me/settlements`, `GET /merchants/me/settlements/export`, + sheets (`DailyClose`, `CounterMode`, `Fiado`, `Expenses`, `CustomerCrm`, `AccountingMonthly`, `BarcodeQuickPos`). | OK (`sales*`, `boletas`, `settlements` en `compat_merchant_v2.rs`) | OK | Ninguno | **Honestidad (`:91`):** `SIMULADA_SANDBOX` se muestra como `"Emitida"`. `iframe` de boleta usa `sandbox=""`. Etiqueta `PENDING` como `"Pendiente"` (vs `"Por confirmar"` en Agente). Liquidaciones dicen `"48 h hábiles"`. |
| 7 | `dashboard/CobrosFlow.tsx` (698 l.) | K1 Mis cobros POS, K6 Detalle/Reembolso/Disputa, Carga masiva CSV | `GET /payment-links/overview`, `GET /payment-links/:id/detail`, `POST /payment-links/bulk`, `POST /payment-links/:id/reminders`, `POST /payment-links/:id/cancel`, `POST /payment-links/:id/refund`, `POST /payment-links/:id/dispute`. | PARCIAL (`overview`, `detail`, `bulk`, `cancel` OK; `reminders`, `refund`, `dispute` **STUB**) | OK | **B-01** (`503-SBX` al crear/emitir) | Copy `:55,633` usa `"Cancelado"` (confuso en Perú con pagado). `:588` dice `"1% + IGV"` (omite mín. `S/ 4.50`). `:613` dice `"48 h hábiles"`. Sin `usePublicFeatures`. |
| 8 | `dashboard/CobrosHubScreen.tsx` (283 l.) | K2 Elegir cliente / Escáner QR Kuota (dentro de `CobrosFlow`) | `POST /merchants/me/contacts/lookup`, `GET /payment-links/public/:code`. | OK | OK | Ninguno | Recientes en `localStorage` (`kuota.recent_contacts`). Invitación WhatsApp `:162` dice `"validar tus pagos Yape y Plin gratis"`. |
| 9 | `dashboard/PaymentLinkScreen.tsx` (726 l.) | K3–K5 Emisión de link de cobro + QR 360pay + Polling | `POST /payment-links`, `PATCH /payment-links/:id/customer`, `POST /payment-links/:id/issue`, `POST /payment-links/:id/reminders`, `POST /payment-links/:id/cancel`, `GET /payment-links/:id` (polling), `GET /merchants/me/profile-access`, `GET /merchants/me/products` (vía selector). | PARCIAL (`reminders` **STUB**; resto OK) | OK | **B-01** (`503-SBX` en `POST /payment-links`, `/issue`) | **BUG copy/cálculo (`:296-303,532`):** calcula `etaDate = Date.now() + 48h` **calendario**, pero muestra **`48 h hábiles ({etaDate})`**. `:459` sí muestra correctamente `1% · mín. S/ 4.50 + IGV`. |
| 10 | `dashboard/ProfileScreen.tsx` (1561 l.) | P1–P10 Cuenta del comercio (negocio, facturación OSE, CCI, equipo, seguridad, notificaciones, ARCO, baja) | `GET /merchants/me/account-profile`, `PUT /merchants/me/business`, `PUT/DELETE /merchants/me/avatar`, `GET/PUT /merchants/me/billing`, `PUT /merchants/me/settlement-account`, `DELETE /merchants/me/settlement-account/pending`, `PUT /merchants/me/notifications/preferences`, `GET /merchants/me/v2/subscriptions`, `POST /merchants/me/v2/subscriptions/:id/cancel`, `GET /merchants/me/kuota-invoices`, `GET /merchants/me/team`, `GET /faq`, `GET /merchants/me/arco-export`, `POST /merchants/me/account/delete` + `ProfileKycModal`, `ProfileTeamModal`, `ComplaintsBookModal`, `LegalDocumentModal`, `PaymentSecurityPanels`, `BiometricSetupSheet`. | PARCIAL (`account-profile`, `billing`, `settlement-account`, `team`, `arco-export`, `delete`, `kyc/*` OK; `notifications/preferences`, `kuota-invoices`, `cancel_pending_settlement`, `biometric/*` **STUB**) | OK | `FACE_MATCH` indirecto en `ProfileKycModal`; reclamos/legales rotos en Rust | Copy `:753` `"KuotaPay (1%) y boletas"`, `:864` `"abonos en 48 h"`. Incluye `handleDeleteAccount`, revocación biométrica y descarga ARCO. |
| 11 | `dashboard/PaymentSecurityPanels.tsx` (401 l.) | Subpaneles de `ProfileScreen`: Cambiar PIN, Dispositivos, Límites, Alertas | `POST /auth/pin/change`, `GET /merchants/me/payments/devices`, `POST /auth/sessions/others/close`, `DELETE /merchants/me/payments/devices/:ref`, `GET/PUT /merchants/me/payments/limits`, `DELETE /merchants/me/payments/limits/pending`, `GET /merchants/me/payments/alerts`. | PARCIAL (`pin/change`, `others/close` OK; `devices`, `revoke`, `limits`, `alerts` **STUB**; `DELETE limits/pending` mapeado a `get_payment_limits`) | OK | Ninguno | En Rust los límites editados **no persisten** y `devices` siempre muestra 1 equipo `dev_current`. |
| 12 | `dashboard/NotificationsSheet.tsx` (250 l.) | P11 Centro de notificaciones (desde `App.tsx`) | `GET /merchants/me/notifications/inbox`, `POST /merchants/me/notifications/:id/read` (y `'all'`). | **STUB** (`inbox` siempre vacío `items: []`, `read` no persiste) | OK | Ninguno | Encuadre limpio sin botones simulados, pero contra Rust nunca muestra avisos reales. |
| 13 | `dashboard/KuotearModal.tsx` (265 l.) | **HUÉRFANA** · Crédito v1 congelado (`0` imports) | `GET /merchants/me/kuotear`, `POST /credit/simulations`. | PARCIAL (`kuotear` devuelve `get_v2_home` sin `.credit`/`.score`; `simulations` tras flag `CREDIT`) | OK (tras flag `CREDIT`) | `FLAG:CREDIT` (`503 FEATURE_OFF`) | `console.error` en `:29`. Copy `:160`: **`"acreditación al instante"`** (incorrecto frente a 48 h). Navega a rutas v1 (`buy_on_credit`, `payment_link`) inexistentes en `App.tsx`. |
| 14 | `pay/PayPage.tsx` (310 l.) | `/pay/:code` Checkout público del cliente pagador | `GET /payment-links/public/:code` (carga + polling cada 6 s). | OK (mientras link no sea bloqueado) | OK | **B-01** (`503-SBX` en `/pay/*` en prod) | Pantalla pública limpia. No tiene botón de simulación sandbox (solo lectura + código 360pay + QR + polling). |
| 15 | `v2/MyProductsScreen.tsx` (613 l.) | M1–M3 Catálogo de módulos / Suscripciones | `GET /merchants/me/v2/products`, `POST /merchants/me/v2/products/:code/interest`, `POST /merchants/me/v2/subscriptions`. | OK (`products`, `subscriptions`); `interest` **STUB** | OK | `FLAG:CREDIT` (`:160` oculta `BNPL_DAILY` y `LEVEL_CREDIT` si `!publicFeatures.credit`) | Sección `"Próximamente"` (`:316`). Copy `"2 meses gratis"` (`:476`) en toggle anual. |
| 16 | `v2/FormalizationFlow.tsx` (493 l.) | F1–F6 Formalización con RUC (SUNAT + CCI) | `GET /merchants/me/ruc/lookup/:ruc`, `POST /merchants/me/formalize`. | OK | OK | Ninguno | Copy `:343,403`: `"1% + IGV"` (omite mín. `S/ 4.50`) y `"48 h hábiles"`. |
| 17 | `v2/AgentScreen.tsx` (913 l. aprox.) | G1–G6, G8–G9 Agente WhatsApp (chats, takeover, cobros) | `GET /agent/overview`, `GET /agent/conversations`, `GET /agent/conversations/:id`, `POST /agent/conversations/:id/takeover`, `POST /agent/conversations/:id/messages`, `GET /agent/payments`, `POST /agent/payments/:id/cancel`, `POST /agent/charge`, `PUT /agent/config`, `POST /payment-links`, `POST /payment-links/:id/issue`. | PARCIAL (`overview`, `config`, `conversations` OK; `takeover`, `messages`, `payments`, `cancel`, `charge` **STUB**) | OK | `FLAG:OPENWA` (ya no usado); **B-01** si cobra vía `payment-links`; **B-03** webhook WA `503` | Comentario `:2` dice `"el agente NO emite boletas"`, pero `:335,465,473` hablan de `"boleta automática"`. `:857` mezcla términos (`"Validada"` / `"anular pendientes cancelados"`). Etiqueta `"Por confirmar"` (`:665,701`). |
| 18 | `v2/AgentConnectPanel.tsx` (260 l. aprox.) | G1 Conectar WhatsApp Meta Cloud / Embedded Signup (dentro de `AgentScreen`) | `POST /agent/whatsapp/quick-connect`, `POST /agent/whatsapp/disconnect`, `GET /agent/whatsapp/status`, `PUT /agent/meta-cloud`, `GET /agent/meta/embedded-signup/config`. | PARCIAL (`quick-connect`, `status`, `disconnect`, `config` OK; `meta-cloud` y `embedded-signup/exchange` **STUB**) | OK | **B-03** (sin env Meta en Railway) | Sin OpenWA; enlace directo a Meta OAuth. |
| 19 | `v2/AgentBotStudio.tsx` (620 l. aprox.) | Configuración cerebro IA, horarios y filtro de contactos (dentro de `AgentScreen`) | `PUT /agent/config`, `POST /agent/brain/test` (vía `v2Api`). | OK | OK | Ninguno | Copy placeholder `:286` `"Delivery gratis desde S/ 120"`. |
| 20 | `v2/BuyerOnboardingFlow.tsx` (957 l.) | U1–U5 Registro comprador ("Quiero comprar") | `POST /onboarding/otp/send`, `POST /onboarding/otp/verify`, `POST /buyer/register`, `POST /legal/consents`. | PARCIAL (`otp/send` **502-OTP** en prod; resto OK) | OK | **B-03** (`502-OTP`); **B-04** | Muestra `devOtpHint` cuando el backend devuelve `dev_code` (solo fuera de prod en Rust). |
| 21 | `v2/BuyerApp.tsx` (868 l.) | Shell Comprador (tabs Inicio, Red, Prefs, Cuenta U8) | `GET /buyer/me`, `PUT/DELETE /buyer/avatar`, `GET /buyer/budget`, `PUT /buyer/preferences`, `PUT /buyer/profile`, `POST /buyer/account/delete`, `DELETE /buyer/learned-preferences*`, `POST /buyer/pin/change`, `GET /buyer/devices`, `POST /buyer/devices/:id/revoke`, `POST /buyer/logout`. | PARCIAL (`me`, `budget`, `delete` OK; `preferences`, `profile`, `avatar`, `pin/change`, `devices`, `revoke`, `learned-preferences`, `logout` **STUB**) | OK | Ninguno | Incluye modal de cambio de PIN, dispositivos y eliminación de cuenta, pero en Rust son stubs `ok: true` / `[]`. |
| 22 | `v3/AgenticStoreScreen.tsx` (284 l.) | F3 Acceso ligero a Tienda Online y Kuota Studio (+ Escáner IA) | `GET /store/me` (SSE sync) + `AiProductScannerModal` (`POST /store/me/products/ai-scan`, `POST /store/me/products/ai-confirm`). Botones abren `KUOTA_STUDIO_URL` y `wa.me`. | OK | OK | `agentic_commerce: true` siempre | La gestión completa vive en web (`/studio`), no en APK. |
| 23 | `v3/BuyerAgenticHome.tsx` (2013 l.) | B1–B8 Agente comprador IA (chat, voz, propuestas, pago 360 Pay, pedidos, MCP, mandatos AP2) | `GET/PUT /buyer/budget`, `GET/POST /buyer/agent/messages`, `POST /buyer/agent/voice`, `POST /buyer/proposals/:id/choose`, `GET /buyer/orders`, `POST /buyer/orders/:id/confirm-delivery`, `POST /buyer/orders/:id/cancel`, `POST /buyer/orders/:id/rate`, `POST /buyer/orders/:id/refunds`, `GET/POST/DELETE /buyer/mcp-connectors`, `GET/POST /buyer/mandates`, `POST /buyer/mandates/:id/revoke`, `POST /sandbox/360pay/pay-order`. | PARCIAL (`budget`, `agent/messages`, `agent/voice`, `proposals/choose`, `orders` OK; `confirm-delivery`, `cancel`, `rate`, `refunds`, `mcp-connectors` (lista vacía), `mandates` (no persiste) **STUB**) | OK | **B-01** (`503-SBX` en `pay-order`) | Botón explícito **`Simular pago aprobado (Sandbox Yape / 360 Pay)`** (`:1342-1360`), visible solo si backend devuelve `instructions.sandbox_label`. |
| 24 | `v3/BuyerNetworkView.tsx` (1219 l.) | Red de Comercios + Checkout directo 360 Pay | `GET /buyer/network/stores`, `GET /buyer/network/stores/:slug`, `POST /buyer/orders/direct`. | OK | OK | **B-01** si cobra con 360 Pay; `agentic_commerce: true` | Guarda última dirección en `localStorage`. Copy `"Recojo gratis"` / `"Gratis"` cuando fee=0. |
| 25 | `v3/Phase4HubScreen.tsx` (1249 l.) | F4 BNPL 0%, Crédito por niveles, Cashback 2.5%, Red de Proveedores | `GET /merchants/me/cashback`, `POST /merchants/me/cashback/withdraw`, `GET /merchants/me/network/suppliers`, `GET/PUT /merchants/me/network/my-supplier`, `GET /merchants/me/bnpl`, `POST /merchants/me/bnpl/orders`, `POST /merchants/me/bnpl/orders/:id/pay|convert`, `GET /credit/line`, `GET /credit/levels`, `GET /credit/score/me`, `GET /credit/purchases/active`, `POST /credit/simulations`, `POST /credit/purchases`, `POST /credit/installments/:id/pay`, `POST /credit/purchases/:id/settle`. | **STUB** en todas las rutas (`phase4` y `credit` son valores estáticos / `buyer_simple_ok` en Rust) | OK (bajo flag `CREDIT` para `credit` y `bnpl`) | `FLAG:CREDIT` (`:63,71,115-122,407,454,662,952,1216` ocultan tabs BNPL y Crédito cuando `!publicFeatures.credit`) | **Copy financiero delicado:** `:865` `"TCEA real (sin comisiones)"` con fallback `tcea_pct ?? tea_pct ?? 0` (Rust solo devuelve `tea_pct: 28.0`); `:967` `"3.5% - 1% = 2.5%"` (vs `market_pos_pct: 3.44` en Rust y sin mencionar mín. S/ 4.50 + IGV). |

### Modales/sheets clave fuera de `screens/` (`frontend/src/components/`)

- `AiProductScannerModal.tsx` → `POST /store/me/products/ai-scan`, `POST /store/me/products/ai-confirm` (OK Rust/Express).
- `BarcodeQuickPosSheet.tsx` → `GET /merchants/me/products/by-barcode/:code`, `POST /merchants/me/products/quick-sale` (OK).
- `CounterModeSheet.tsx` → `GET/POST/DELETE /merchants/me/cashier-link` (OK).
- `DailyCloseSheet.tsx` → `GET /merchants/me/daily-close`, `PUT .../settings`, `POST .../send` (OK).
- `ExpensesSheet.tsx` → `GET/POST/DELETE /merchants/me/expenses` (OK).
- `FiadoSheet.tsx` → `GET/POST/DELETE /merchants/me/receivables`, `.../payments`, `.../remind` (`remind` STUB en Rust).
- `ProfileKycModal.tsx` → `GET /onboarding/kyc-capabilities`, `POST /onboarding/dni/scan`, `POST /merchants/me/kyc/documents`, `POST /merchants/me/kyc/start` (OK; `FACE_MATCH` gateado en backend).
- `ProfileTeamModal.tsx` → `GET/POST/DELETE /merchants/me/team` (OK).
- `ProfileBillingModals.tsx` → UI pura (callbacks hacia `ProfileScreen`).
- `SalesGoalCard.tsx` → `GET/PUT /merchants/me/goals` (OK).
- `AppUpdateOverlay.tsx` → `fetch(${API_BASE}/health)` + escucha evento `kuota:app-update-required` (HTTP 426).
- `ComplaintsBookModal.tsx` → **`POST /api/v1/complaints`** (OK Express, **FALTA en Rust**) + enlace `${API_ORIGIN}/reclamaciones` (**FALTA en Rust**).
- `LegalDocumentModal.tsx` → enlaza a `/legal/privacidad`, `/legal/terminos`, `/legal/transferencias-internacionales`, `/legal/rnpdp`, `/legal/eliminar-cuenta` (últimas 3 **FALTAN en Rust**).

### Wrappers API en `frontend/src/api/` sin ningún llamador en `screens/` ni `components/`

- `client.ts`: `/providers/*`, `/businesses/confirm`, `/kyc/requests`, `/merchants/me/provider-profile`, `/sandbox/openpay/pay`, `/credit/scoring/signals`.
- `payments.ts`: `/providers/payments/session`, `/sandbox/360pay/pay`, `/dev/settle-pending`.
- `v3.ts`: `/buyer/wallet/topup`, `/buyer/wallet/txns`, `/buyer/agent/settings`, `/buyer/agent/request`, `/buyer/agent/orders*`, `/merchants/me/reconciliation/*` (conciliación bancaria vive en Kuota Studio web, no en el APK).

---

## 3. Detalle por flujo crítico

1. **Onboarding / Auth / PIN (`WelcomeScreen` → `CommerceOnboardingFlow` / `BuyerOnboardingFlow` → `SecurityPinScreen` → `LoginScreen`):**
   - Usa `KuotaBiometric` (`biometricPin.ts`) + `AppLockOverlay` + `useSecureScreen` (`FLAG_SECURE`) en `App.tsx`.
   - En producción hoy (B-03): OTP devuelve `502 OTP_DELIVERY_FAILED` porque faltan variables de Meta WhatsApp en Railway.
   - Riesgo crítico en Rust: `biometric_stub_ok` acepta cualquier petición biométrica y `complete_otp_pin_recovery` no emite sesión/tokens (desajuste con `LoginScreen.tsx:362`).
   - Páginas legales y Libro de Reclamaciones accesibles desde `WelcomeScreen` y `ProfileScreen` tienen rutas ausentes en Rust (`/complaints`, `/reclamaciones`, `/legal/transferencias-internacionales`, `/legal/rnpdp`, `/legal/eliminar-cuenta`).

2. **Home / Ventas / Gastos / Fiado (`HomeScreen` → `SalesScreen` + sheets ERP):**
   - `HomeScreen` y `SalesScreen` usan caché SWR + SSE en tiempo real (`/merchants/me/sync/stream` con fallback polling `/sync/state` en `merchantSync.ts`).
   - La operativa diaria (ventas manuales, ingesta Yape/Plin, anulación, metas, gastos, fiado, caja en vivo, cierre diario, contabilidad mensual, CRM, barcode POS, boletas y liquidaciones) tiene endpoints reales tanto en Rust como en Express (salvo `remind_receivable` y notificaciones `inbox`/`read`, que son stub en Rust).
   - Punto de atención honesto: `SIMULADA_SANDBOX` se muestra como `"Emitida"` en `SalesScreen.tsx:91`.

3. **Cobrar / Links / PayPage (`CobrosFlow` → `CobrosHubScreen` → `PaymentLinkScreen` → `PayPage`):**
   - El botón central **Cobrar** (`App.tsx:332`) aplica el gate: `ruc_verified` → `formalization`; `!payments_active` → `my_products` (`KUOTA_POS`); integridad Play Integrity (`verifyDeviceBeforeCharge`).
   - Impacto B-01: en producción con `KUOTA_SANDBOX=1`, crear/emitir cobros y abrir `/pay/*` devuelve `503 SANDBOX_BLOCKED_IN_PRODUCTION`.
   - En Rust, recordatorios, reembolsos y disputas de K6 son stubs.
   - Bug de copy/matemática: `PaymentLinkScreen.tsx:296-303,532` muestra `48 h hábiles` con fecha sumada en horas calendario.

4. **Crédito aKuotas! / BNPL / Cashback / Red (`KuotearModal`, `Phase4HubScreen`, `MyProductsScreen`):**
   - `KuotearModal.tsx` está **huérfano** (0 imports) y además conserva copy prohibido (`"acreditación al instante"`) y destinos inexistentes.
   - `MyProductsScreen` y `Phase4HubScreen` sí respetan `publicFeatures.credit` (`GET /public/features`) y ocultan BNPL/Crédito cuando `CREDIT=0`.
   - En Rust (aun si `CREDIT=1`), **todo** Fase 4 (`phase4/summary`, `cashback`, `network/suppliers`, `my-supplier`, `bnpl/*`, `credit/*`) es estático/stub.
   - Revisar copy de `"TCEA real (sin comisiones)"` y `"3.5% - 1% = 2.5%"` en `Phase4HubScreen`.

5. **Comprador / Agentic / Red (`BuyerApp`, `BuyerAgenticHome`, `BuyerNetworkView`):**
   - `agentic_commerce` está siempre encendido en lanzamiento.
   - Flujos core (`budget`, `agent/messages`, `agent/voice`, `proposals/choose`, `network/stores*`, `orders/direct`) tienen implementación en Rust y Express, aunque el pago 360 Pay depende de B-01 (`503-SBX`).
   - Acciones post-pedido (`confirm-delivery`, `cancel`, `rate`, `refunds`), edición de perfil/preferencias/PIN/dispositivos comprador, conectores MCP y mandatos AP2 son stubs o no persisten en Rust.
   - `BuyerAgenticHome.tsx:1342` tiene botón de simulación sandbox condicionado a `payment.instructions.sandbox_label`.

6. **Agente WhatsApp / Kuota Lens (`AgentScreen`, `AgentConnectPanel`, `AgentBotStudio`, `AgenticStoreScreen`, `AiProductScannerModal`):**
   - OpenWA quedó fuera (`FLAG:OPENWA` y comentario en `AgentConnectPanel.tsx:1`).
   - `AgentScreen` mezcla funciones reales (`overview`, `config`, `brain/test`, `conversations`, `quick-connect`) con stubs en Rust (`takeover`, `messages`, `payments`, `cancel`, `charge`, `meta-cloud`, `embedded-signup/exchange`). En prod (B-03), webhook WA responde `503` por falta de `WHATSAPP_APP_SECRET`.
   - Kuota Lens (`ai-scan`, `ai-confirm`) está conectado en Rust y Express.

7. **Proveedor / Conciliación:**
   - **No hay pantalla de Proveedor** en `frontend/src/screens/`. El rol proveedor mayorista solo existe como pestaña Red dentro de `Phase4HubScreen` (stub en Rust) y el resto migró a comercio unificado / Kuota Studio.
   - **No hay pantalla de Conciliación Bancaria** en la app móvil (`v3Api.*reconciliation*` sin llamadores en `screens/` ni `components/`); vive en web `/studio`.

8. **Cuenta / KYC / Legal (`ProfileScreen`, `FormalizationFlow`, `ProfileKycModal`, `PaymentSecurityPanels`, `ComplaintsBookModal`, `LegalDocumentModal`):**
   - KYC DNI/selfie (`8 MB` en Rust `mod.rs:407-413`) y formalización RUC funcionan en ambos backends.
   - Desajuste crítico de producción en Rust: `ComplaintsBookModal` (`POST /complaints`, link `/reclamaciones`), 3 rutas de `LegalDocumentModal`, y los paneles de seguridad (`devices`, `limits`, `alerts`, `biometric/*`).

---

## 4. Kotlin nativo (`frontend/android/`, 18 archivos `.kt`)

Archivos bajo `frontend/android/app/src/main/java/pe/kuota/app/`:
- **Plugins registrados en `MainActivity.kt:24-31` (8):** `KuotaNotificationsPlugin.kt`, `KuotaSecurePlugin.kt`, `KuotaBiometricPlugin.kt`, `KuotaVaultPlugin.kt`, `KuotaIntegrityPlugin.kt`, `KuotaPlayIntegrityPlugin.kt`, `KuotaFilesPlugin.kt`, `KuotaRustPlugin.kt`.
- **Motor Rust JNI:** `KuotaRustBridge.kt` (carga `libkuota_android_jni.so` con fallback Kotlin).
- **Servicios/Workers/UI nativa (9):** `KuotaAlertChannels.kt`, `KuotaBackgroundAuth.kt`, `KuotaBackgroundSyncWorker.kt`, `KuotaBootReceiver.kt`, `KuotaInboxPollWorker.kt`, `KuotaNotificationService.kt`, `KuotaVoiceSpeaker.kt`, `KuotaWidgetProvider.kt`, `MainActivity.kt`.

**Integración real de `KuotaRustBridge.kt` / `KuotaRustPlugin.kt`:**
- `KuotaNotificationService.kt:378` **sí usa** `KuotaRustBridge.classifyNotification(title, text, pkg)` desde Kotlin.
- `frontend/src/` tiene **0 referencias** a `KuotaRust`, `KuotaRustBridge` ni `KuotaRustPlugin` (los métodos `engineInfo`, `classifyNotification`, `inspectGtin`, `computeFees`, `checkCci`, `validatePin`, `encryptLocalSecret`, `decryptLocalSecret` están expuestos al WebView pero sin consumir por pantallas ni servicios TS).

---

## 5. Banderas `KUOTA_FEATURE_*` y `usePublicFeatures.ts`

Fuente: `frontend/src/hooks/usePublicFeatures.ts` (`GET /api/v1/public/features`), `kuota-rs/crates/kuota-server/src/config.rs:43-53`, `backend/src/security/features.ts:18-48`. En producción el valor por defecto es `false` (responde `503 FEATURE_OFF`).

| Bandera | Env | Uso en UI móvil (`usePublicFeatures`) | Pantallas / rutas afectadas |
| --- | --- | --- | --- |
| `credit` | `KUOTA_FEATURE_CREDIT` | **Sí** (`App.tsx:969,974`, `MyProductsScreen.tsx:160`, `Phase4HubScreen.tsx:63,71,115-122,407,454,662,952,1216`) | `Phase4HubScreen` (tabs BNPL y Crédito), `MyProductsScreen`, `KuotearModal` (huérfano). |
| `cx_voice` | `KUOTA_FEATURE_CX_VOICE` | No usado en pantallas móviles | Portal CX Voz (`/api/v1/cx/*`). |
| `openpay` | `KUOTA_FEATURE_OPENPAY` | No usado en pantallas móviles | `/webhooks/openpay`, `/sandbox/openpay/pay` (wrapper sin llamadores en `client.ts`). |
| `openwa` | `KUOTA_FEATURE_OPENWA` | No usado en pantallas móviles | `/openwa/*`, `/agent/openwa/*` (ya retirado de `AgentScreen`/`AgentConnectPanel`). |
| `face_match` | `KUOTA_FEATURE_FACE_MATCH` | No usado en `usePublicFeatures` (se lee vía `/onboarding/kyc-capabilities`) | `ProfileKycModal`, `CommerceOnboardingFlow` (cotejo facial secundario). |
| `tiktok` | `KUOTA_FEATURE_TIKTOK` | No usado en pantallas móviles | `/api/v1/tiktok/*`. |
| `office` | `KUOTA_FEATURE_OFFICE` | No usado en pantallas móviles | Portal Kuota Office (`/api/v1/office/*`). |
| `archify` | `KUOTA_FEATURE_ARCHIFY` | No usado en pantallas móviles | `/api/v1/archify/*`. |
| `agentic_commerce` | (siempre `true`) | Declarado en `PublicFeatures` (default `true`) | `AgenticStoreScreen`, `BuyerAgenticHome`, `BuyerNetworkView`, `/mcp`. |

---

## 6. Hallazgos de estados honestos y copy financiero / legal

| Severidad | Ubicación | Hallazgo |
| --- | --- | --- |
| **Alta** | `PaymentLinkScreen.tsx:296-303,532` | Calcula `etaDate = Date.now() + 48 * 3600_000` (**horas calendario**), pero anuncia **`48 h hábiles ({etaDate})`**. En viernes/sábado muestra domingo/lunes como día hábil. |
| **Alta** | `KuotearModal.tsx:160` | Dice **`"con acreditación al instante"`** para links de cobro (contradice abono 48 h). Pantalla huérfana pero sigue en el repo. |
| **Alta** | `SalesScreen.tsx:91` | Mapea `SIMULADA_SANDBOX` → **`"Emitida"`**, sin distinguir comprobantes de prueba vs aceptados por SUNAT. |
| **Alta** | `Phase4HubScreen.tsx:865,721` | Muestra **`"TCEA real (sin comisiones)"`** haciendo fallback `tcea_pct ?? tea_pct ?? 0` (confunde TEA con TCEA; Rust solo retorna `tea_pct: 28.0` estático). |
| **Media** | `WelcomeScreen.tsx:146`, `WelcomeIntroStory.tsx:89`, `HomeScreen.tsx:616`, `ProfileScreen.tsx:753`, `CobrosFlow.tsx:588`, `FormalizationFlow.tsx:403` vs `PaymentLinkScreen.tsx:459`, `LegalDocumentModal.tsx:234` | Tarifa KuotaPay inconsistente: unas pantallas dicen `1%` o `1% + IGV`, omitiendo el mínimo real **`S/ 4.50 + IGV`** (`frontend/src/config/fee.ts`). |
| **Media** | `Phase4HubScreen.tsx:967` vs `compat_v3_pos_agent_buyer.rs:1584` | Copy afirma `"POS tradicional cobra 3.5% y KuotaPay cobra 1%. Esa diferencia del 2.5%..."`, pero Rust devuelve `market_pos_pct: 3.44` (`3.44 - 1.0 = 2.44%`), sin considerar IGV ni mínimo S/ 4.50. |
| **Media** | `HomeScreen.tsx:438`, `ProfileScreen.tsx:864`, `WelcomeIntroStory.tsx:102`, `ProfileNotificationsModal.tsx:134` vs `PaymentLinkScreen.tsx`, `SalesScreen.tsx`, `CobrosFlow.tsx`, `FormalizationFlow.tsx`, `HelpFab.tsx`, `LegalDocumentModal.tsx` | Unos dicen **`"48 h"`** y otros **`"48 h hábiles"`**. |
| **Media** | `CobrosFlow.tsx:55,633`, `AgentScreen.tsx:665,701,857`, `SalesScreen.tsx:334,600,664` | Mezcla `"Cancelado"` (en Perú suele interpretarse como *pagado*) para `CANCELLED`, `"Pendiente"` en Ventas vs `"Por confirmar"` en Agente, y `"anular pendientes cancelados"` en `AgentScreen.tsx:857`. |
| **Media** | `AgentScreen.tsx:2` vs `:335,465,473` | Comentario indica que el agente NO emite boletas; el UI dice `"Emite boleta automática con RUC"` / `"boleta automática"` (aclarar que la genera Kuota Payments, no el bot). |
| **Baja** | `BuyerAgenticHome.tsx:1342-1360` | Banner/botón `"Simular pago aprobado (Sandbox Yape / 360 Pay)"` correctamente condicionado a `instructions.sandbox_label` (buena práctica de honestidad en modo sandbox). |
| **Baja** | `ComplaintsBookModal.tsx:186,249`, `LegalDocumentModal.tsx:80,215,237` | Plazos legales correctos (`15 días hábiles` Libro de Reclamaciones Ley 29571/31435; `10 días hábiles` ARCO Ley 29733), pero los endpoints/enlaces en Rust están rotos. |
| **Baja** | `CobrosHubScreen.tsx:162`, `WelcomeIntroStory.tsx:53,77` | Declara Validador Yape/Plin **`gratis` / `0 % comisión`** (alineado con modelo de negocio actual). |
