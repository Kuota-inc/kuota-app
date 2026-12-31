# Deuda Técnica, Mocks, Stubs y Rutas Deshabilitadas — Kuota Android

> **Fecha de inventario:** 2026-12-31 · **Fase 0 · Tarea 3.4 (solo lectura)**  
> **Rama / Commit base:** `stream/0-fase0-inventario` @ `998313e`  
> **Alcance escaneado:** `kuota-rs/crates/**`, `backend/src/**`, `frontend/src/**`, `frontend/android/app/src/**` (excluyendo `node_modules`, `target`, `dist`, `build`, `jniLibs`, `res`, `assets`, `scrapers/scrap-sunat`).  
> **Nota metodológica:** El grafo `codebase-memory-mcp` estaba desactualizado (`2026-12-12`); todos los hallazgos y números de línea provienen de lectura directa del código fuente. Los nombres de streams son sugeridos por dominio y se consolidan en `docs/plan/GAP-MAP.md`.

---

## 1. Resumen ejecutivo

| Categoría | Conteo (producción) | Notas clave |
| --- | ---: | --- |
| Marcadores `TODO` / `FIXME` / `HACK` / `XXX` | **0** | 1 falso positivo en JSDoc (`frontend/src/config/support.ts:8`, máscara `+51 9XX XXX XXX`). |
| `unimplemented!` / `todo!` / `panic!` / `not implemented` (Rust prod) | **0** | Ningún panic explícito ni macro pendiente en los crates de producción. |
| Rutas con errores `501` / `503` / `409` / `403` / `410` / feature-gate | **45+ endpoints / grupos** | Ninguna ruta retorna `501`. Existen 8 grupos `FEATURE_OFF` (`503`), gates `SANDBOX_BLOCKED_IN_PRODUCTION` (`503`), `EXPRESS_MONEY_WRITES_BLOCKED` (`503`), `PAYMENT_GATEWAY_REQUIRED` (`409`), `REPAYMENT_GATEWAY_NOT_CONFIGURED` (`503`), `WALLET_TOPUP_DISABLED_PHASE1` (`403`), `IDENTITY_LEVEL_REQUIRED`/`_2_REQUIRED` (`403`), `OTP_DELIVERY_FAILED` (`502`), proveedores KYC/RENIEC/360Pay/Face/Voice (`502`/`503`) y 3 endpoints retirados/deprecados (`410`). |
| Handlers no-op / stub / hardcoded en **Rust** (`kuota-server`) | **~50 rutas** | `biometric_stub_ok` (8 rutas), `buyer_simple_ok` (~32 rutas montadas), `buyer_empty_list` (6 rutas), más stubs con JSON fijo (`geo_*`, `get_cashback`, `get_network_suppliers`, `get_credit_*`, `get_boleta_html`, `resend_boleta`, `remind_receivable`, `listener_telemetry`, `get_push_status`, `get_payment_limits`, `get_payment_devices`, `link_refund`, `link_dispute`, `dev_settle_pending`, `upload_store_media`, `verify_integrity`, `register_push_token`, etc.). |
| Mocks / simuladores / fallbacks en **Express** (`backend/src`) | **9 módulos** | Principalmente modos sandbox bien acotados (`openpay.ts`, `messaging.ts`, `webhook.routes.ts`), fallback `COMPROBANTE_INTERNO` en `sunatBilling.ts`, `CAPTION_FALLBACK` en `voucherVision.service.ts` y scraper Python en `sunat.service.ts`. **0 mocks de Bsale** (término inexistente en todo el repo). |
| Mocks / demo en **Frontend** y **Android** | **1 suite demo aislada + 2 fallbacks** | `frontend/src/demo/mock.ts` está 100 % aislado (0 imports desde `frontend/src/**` fuera de `src/demo/`). En Android: fallback Kotlin de `KuotaRustBridge.kt` si no carga `libkuota_android_jni.so`. |
| `#![forbid(unsafe_code)]` en crates Rust obligatorios | **4 / 4 cumplen** (+ `kuota-face-worker`) | Solo `kuota-android-jni` omite la directiva por contener 12 exports FFI `#[unsafe(no_mangle)]` (conforme a `.agents/rules/rust-only.md`). |
| Riesgos `float` (`f32`/`f64`/JS `number` decimal) en montos | **7 sitios Rust + ~25 sitios Express** | `kuota-core::pricing` y `backend/src/security/pricing.ts` usan enteros (`i64` / bps). Los riesgos remanentes están en parseo `f64 * 100.0`, división `/ 1.18`, tasas planas con `Math.round(x * 0.05)`/`0.055`, y campos `f64` en `landing.rs` y vistas Leptos. |

> **Correcciones importantes respecto a suposiciones previas:**
> - **`merchantErp.service.ts` (Bsale):** NO contiene mocks ni stubs de Bsale. Una búsqueda exacta de `bsale` en todo el repositorio devolvió **0 coincidencias**. El servicio ejecuta SQL real sobre `products`, `sales`, `merchant_sales_goals`, `merchant_receivables`, `merchant_expenses` y `electronic_receipts`.
> - **`scoring.service.ts`:** En Express implementa scoring SQL real (con neutralidad `paymentScore = 100` cuando no hay cuotas vencidas y `base = 300`). Sin embargo, en **Rust** `get_credit_score` (`compat_v3_pos_agent_buyer.rs:1665`) sí es un stub hardcodeado (`total: 710`).

---

## 2. Tabla de rutas y flujos bloqueados / no disponibles

| Endpoint / Archivo:Línea | Código HTTP / Error | Qué bloquea | Stream sugerido |
| --- | --- | --- | --- |
| **Express** `ALL /api/v1/{payment-links,webhooks/360pay,webhooks/openpay,credit/purchases,merchants/me/bnpl,merchants/me/cashback/withdraw}` (POST/PUT/PATCH/DELETE) · `backend/src/app.ts:57-73, 214-228` | `503` · `EXPRESS_MONEY_WRITES_BLOCKED` | Bloquea escrituras de dinero en Express cuando `KUOTA_EXPRESS_BLOCK_MONEY_WRITES=1` o `NODE_ENV=production && VERCEL && KUOTA_ALLOW_EXPRESS_MONEY_WRITES!==1`. Obliga a pasar por Rust. | Arquitectura / Paridad Rust |
| **Express** `/api/v1/credit/*` · `backend/src/app.ts:276-280`, `backend/src/security/features.ts:75-83` | `503` · `FEATURE_OFF` | Bloquea módulo de Crédito y BNPL en producción (bandera `KUOTA_FEATURE_CREDIT`, default `0` en prod). | S2 Crédito |
| **Express** `/api/v1/openwa/*`, `/api/v1/agent/openwa/*` · `backend/src/app.ts:268-269` | `503` · `FEATURE_OFF` | Bloquea OpenWA en prod (`KUOTA_FEATURE_OPENWA`). | Post-lanzamiento (Mensajería) |
| **Express** `/api/v1/cx/*`, `/api/v1/tiktok/*`, `/api/v1/office/*`, `/api/v1/archify/*`, `/api/v1/kyc/face-match/*` · `backend/src/app.ts:270-274` | `503` · `FEATURE_OFF` | Módulos apagados por defecto en producción (`KUOTA_FEATURE_{CX_VOICE,TIKTOK,OFFICE,ARCHIFY,FACE_MATCH}`). | Post-lanzamiento |
| **Express** `/api/v1/webhooks/openpay`, `/api/v1/sandbox/openpay` · `backend/src/app.ts:282-284`, `webhook.routes.ts:242,337` | `503` · `FEATURE_OFF` | Bloquea Openpay en prod (`KUOTA_FEATURE_OPENPAY`). | S1 Riel |
| **Rust** `/api/v1/credit/{*rest}`, `/api/v1/merchants/me/bnpl`, `/api/v1/merchants/me/bnpl/{*rest}` · `kuota-rs/crates/kuota-server/src/routes/mod.rs:334-338` | `503` · `FEATURE_OFF` | Bloquea Crédito/BNPL cuando `KUOTA_FEATURE_CREDIT` está apagado. | S2 Crédito |
| **Rust** `/api/v1/sandbox/openpay/pay`, `/api/v1/webhooks/openpay` · `mod.rs:343-346` | `503` · `FEATURE_OFF` | Bloquea Openpay cuando `KUOTA_FEATURE_OPENPAY` está apagado. | S1 Riel |
| **Rust** `/api/v1/office/{*rest}`, `/api/v1/cx/{*rest}`, `/api/v1/archify/{*rest}`, `/api/v1/openwa/{*rest}`, `/api/v1/agent/openwa/{*rest}`, `/api/v1/tiktok/{*rest}` · `mod.rs:360-397` | `503` · `FEATURE_OFF` | Módulos apagados en lanzamiento según banderas `KUOTA_FEATURE_*`. | Post-lanzamiento |
| **Express** `POST /api/v1/credit/installments/:id/pay` y `POST /api/v1/credit/purchases/:id/settle` · `backend/src/routes/credit.routes.ts:17-18, 495, 560` | `409` · `PAYMENT_GATEWAY_REQUIRED` | Impide marcar cuotas/compras como pagadas sin confirmación bancaria real cuando `KUOTA_SANDBOX=0`. | S2 Crédito |
| **Express** `GET /api/v1/credit/line` y `POST /api/v1/credit/purchases` · `backend/src/routes/credit.routes.ts:79-86, 191-198` | `403` · `IDENTITY_LEVEL_2_REQUIRED` | Exige identidad Nivel 2 (Didit aprobado + RUC validado + cuenta de abono) para consultar/usar crédito. | S2 Crédito / S6 Roles (B-04) |
| **Express** `POST /api/v1/merchants/me/bnpl/orders/:id/pay` · `backend/src/routes/phase4.routes.ts:660-664` | `503` · `REPAYMENT_GATEWAY_NOT_CONFIGURED` | Bloquea pago directo de órdenes BNPL fuera de sandbox hasta conectar pasarela en vivo. | S2 Crédito |
| **Express** `POST /api/v1/buyer/wallet/topup` · `backend/src/routes/buyer.routes.ts:493-502` | `403` · `WALLET_TOPUP_DISABLED_PHASE1` | Deshabilita recarga de saldo prepagado en Fase 1 (cero custodia) fuera de sandbox. | Cumplimiento / Comprador |
| **Express** `POST /api/v1/payment-links` (via `checkLinkLimits`) · `backend/src/security/limits.ts:142-146` | `403` · `IDENTITY_LEVEL_REQUIRED` | Bloquea creación de links de cobro si `identity_level < 1` (sin DNI RENIEC, selfie ni consentimiento Ley 29733). | S6 Roles (B-04) |
| **Express** `POST /api/v1/payment-links`, `/:id/issue`, `/:id/sync-360pay`, `POST /api/v1/webhooks/{360pay,openpay}`, `POST /api/v1/sandbox/{360pay/pay,360pay/pay-order,openpay/pay}`, `GET /pay/{:code,order/:orderId}` · `paymentLink.routes.ts:123,757,796`, `webhook.routes.ts:28,89,179,246,341`, `payPage.routes.ts:679,734` | `503` · `SANDBOX_BLOCKED_IN_PRODUCTION` | Modo degradado si `NODE_ENV=production` y `KUOTA_SANDBOX=1`: detiene cobros, webhooks y páginas de pago. | S1 Riel (B-01) |
| **Express** `POST /api/v1/sandbox/{360pay/pay,360pay/pay-order,openpay/pay}` · `webhook.routes.ts:94,184,346` | `503` (`404` fuera de prod) · `SANDBOX_DISABLED_IN_PRODUCTION` | Bloquea simuladores de pago en producción. | S1 Riel |
| **Rust** `POST /api/v1/payment-links`, `/payment-links/{id}/pay-sandbox`, `/sandbox/360pay/pay`, `/sandbox/360pay/pay-order` · `payments.rs:64-70,150-163`, `compat_v3_pos_agent_buyer.rs:366-379`, `store.rs:207-220` | `503` (`403` fuera de prod) · `SANDBOX_BLOCKED_IN_PRODUCTION` / `SANDBOX_DISABLED` | Bloquea creación de links si `sandbox_blocked` y bloquea simuladores de pago fuera de sandbox. | S1 Riel (B-01) |
| **Express** `POST /api/v1/onboarding/otp/send`, `POST /api/v1/auth/biometric/enroll/start`, `POST /api/v1/auth/pin/recover/otp/start` · `onboarding.routes.ts:138-145`, `biometric.routes.ts:180-182`, `pinRecovery.routes.ts:318-327` | `502` · `OTP_DELIVERY_FAILED` | En prod, si WhatsApp/SMS no entrega realmente (o devuelve `simulated: true`), aborta el flujo sin persistir el OTP. | B-03 / Mensajería |
| **Rust** `POST /api/v1/onboarding/otp/send` (y `pin/recover/otp/start` que delega a `send_otp`) · `compat_auth.rs:246-252` | `502` · `OTP_DELIVERY_FAILED` | En prod, si `whatsapp_live()` es falso o falla Meta Cloud API, bloquea registro y recuperación de PIN por OTP (sin fallback SMS/Twilio en Rust). | B-03 / S6 Roles (B-04) |
| **Express** `POST /api/v1/onboarding/merchant-kyc/:requestId/verification`, `POST /api/v1/kyc/...` · `onboarding.routes.ts:599-609`, `provider.routes.ts:364-366` | `503` `KYC_PROVIDER_REQUIRED` / `502` `KYC_PROVIDER_UNAVAILABLE` | Bloquea verificación KYC en prod si Didit no está configurado o no responde. | KYC / Biometría |
| **Rust** `POST /api/v1/onboarding/merchant-kyc/{id}/verification`, `POST /api/v1/merchants/me/kyc/start` · `compat_auth.rs:619-625,655,692-696`, `kyc.rs:679-685,732-745` | `503` `KYC_PROVIDER_REQUIRED` / `502` `KYC_PROVIDER_UNAVAILABLE` / `DIDIT_UPSTREAM_ERROR` / `DIDIT_UNREACHABLE` | Bloquea inicio de KYC si Didit no está configurado o falla. | KYC / Biometría |
| **Express** `POST /api/v1/auth/pin/recover/start`, `complete` y `POST /api/v1/merchants/me/kyc/...` · `pinRecovery.routes.ts:93,189`, `merchantV2.routes.ts:1624` | `503` / `502` · `DIDIT_UNAVAILABLE` | Bloquea recuperación de PIN biométrica / KYC Didit si no está habilitado o no responde. | KYC / Auth |
| **Rust** `POST /api/v1/auth/pin/recover/start`, `/complete` · `compat_auth.rs:1587-1613` | `503` · `DIDIT_RECOVERY_NOT_CONFIGURED` | Deshabilita recuperación de PIN vía Didit fuera de sandbox; redirige a OTP WhatsApp. | KYC / Auth |
| **Rust** `POST /api/v1/webhooks/didit` · `kyc.rs:855-861` | `503` · `DIDIT_WEBHOOK_SECRET_MISSING` | Rechaza webhooks Didit fuera de sandbox sin `DIDIT_WEBHOOK_SECRET`. | KYC / DevOps |
| **Rust** `POST /api/v1/webhooks/whatsapp` · `whatsapp.rs:317-323` | `503` · `WHATSAPP_APP_SECRET_MISSING` | Rechaza webhooks Meta WhatsApp fuera de sandbox sin `WHATSAPP_APP_SECRET`. | Mensajería / DevOps |
| **Express** y **Rust** `GET /api/v1/onboarding/reniec/:dni` · `reniec.ts:295,313`, `onboarding.routes.ts:270`, `kyc.rs:482-504` | `502` `RENIEC_UNAVAILABLE` / `503` `RENIEC_NOT_CONFIGURED` | Bloquea lookup RENIEC si falta `KUOTA_RENIEC_API_TOKEN` o el proveedor externo falla. | KYC / RENIEC |
| **Express** `POST /api/v1/payment-links/:id/issue`, `/:id/sync-360pay`, afiliación 360Pay · `paymentLink.routes.ts:776,813`, `merchantV2.routes.ts:1902` | `502` · `PAY360_UNAVAILABLE` | Falla emisión/sincronización/afiliación cuando 360 Pay no responde. | S1 Riel |
| **Rust** `POST /compare` (en `kuota-face-worker`) · `kuota-face-worker/src/lib.rs:446-451,497-502` | `503` · `ENGINE_NOT_LOADED` / `WORKER_SHUTTING_DOWN` | Worker facial no disponible si modelos ONNX no cargaron o está apagándose. | KYC / Biometría |
| **Express** `faceVision.ts:175` / `faceMatch.service.ts:144,238,283` | `503` · `FACE_UNAVAILABLE` (degrada sin bloquear KYC) | Cotejo facial secundario degradado (no bloquea aprobación KYC). | KYC / Biometría |
| **Express** `buyerAiAgent.service.ts:265-270` (transcripción voz comprador) | `503` · `VOICE_TRANSCRIPTION_UNAVAILABLE` | Bloquea transcripción de nota de voz cuando no hay motor Gemini/Whisper disponible. | IA / Comprador |
| **Express** y **Rust** `GET /api/v1/merchants/me/sync/stream` y `GET /public/cashier/:token/stream` · `merchant.routes.ts:484`, `cashierPage.routes.ts:54`, `sales.rs:306` | `503` · `SSE_CAPACITY_POLL_FALLBACK` | Rechaza nuevas conexiones SSE al alcanzar capacidad máxima; indica polling cada 5 s. | Infra / 10K SSE |
| **Express** `security/events.ts:96` y `security/webhook.ts:100` | `503` · `FEATURE_DISABLED` | Pausa operativa por mantenimiento de seguridad / webhooks. | Seguridad / Ops |
| **Express** `GET /app` · `backend/src/routes/webAppPage.routes.ts:27` | `503` (HTML) | Si no existe `backend/assets/webapp/index.html` (bundle Vite no compilado). | Build / Frontend |
| **Express** `POST /api/v1/payment-links/webhook` · `paymentLink.routes.ts:78` | `410` · `ENDPOINT_RETIRED` | Endpoint heredado sin firma retirado permanentemente. | Cerrado (histórico) |
| **Express** `POST /api/v1/auth/biometric-key` y `POST /api/v1/auth/pin/recover` · `biometric.routes.ts:39`, `pinRecovery.routes.ts:271` | `410` · `ENDPOINT_DEPRECATED` | Endpoints reemplazados por `/enroll/start`+`complete` y `/pin/recover/start`+`complete`. | Cerrado (histórico) |
| **Express** `POST /api/v1/legal/complaints` · `legal.routes.ts:598` | `503` · `TRY_AGAIN` | Si no se pudo generar código único de hoja de reclamación. | Legal |
| **Rust** `POST /api/v1/archify/scan-url` · `archify.rs:193` | `502` | Fallo de fetch al escanear URL externa. | Archify (apagado en prod) |

---

## 3. Inventario de `TODO` / `FIXME` / `HACK` / `XXX` en código de producción

| Archivo:Línea | Marcador | Texto | Qué bloquea |
| --- | --- | --- | --- |
| *(Ninguno en código de producción)* | — | — | — |

**Falso positivo verificado (no es deuda):**
- `frontend/src/config/support.ts:8` — `/** Devuelve el número formateado (+51 9XX XXX XXX) o el correo oficial si WhatsApp no está configurado. */` (el patrón `XXX` es una máscara de teléfono peruano).

**Verificación de macros incompletas en Rust producción:**
- `unimplemented!`: **0** · `todo!`: **0** · `panic!`: **0** · `not implemented`: **0**.

---

## 4. Inventario de `mock` / `stub` / `simulado` / `placeholder` / `fallback` en código de producción

*(Se excluyen archivos de test como `api_e2e.rs`, `notification.rs` unit tests y atributos HTML/JSX `placeholder=`.)*

### 4.1 Pagos (360 Pay, Openpay, Links)
- **`backend/src/integrations/openpay.ts:2,19-42,74`** — *Mock/Sandbox*: si faltan `OPENPAY_MERCHANT_ID`/`OPENPAY_PRIVATE_KEY` fuera de prod (o con sandbox), `createOpenpayCharge` devuelve cargo ficticio `op_sbx_*` (`in_progress`) y `verifyOpenpaySignature` devuelve `true` fuera de prod. En prod sin credenciales lanza error o rechaza firma.
- **`backend/src/routes/webhook.routes.ts:214,229,331-355`** — *Simulador sandbox*: `POST /sandbox/360pay/pay`, `POST /sandbox/360pay/pay-order` y `POST /sandbox/openpay/pay` (bloqueados en prod).
- **`backend/src/routes/payPage.routes.ts:152,201,226,233,274,573,580`** — UI de pago simulado (solo visible cuando `sandbox=true`).
- **`backend/src/security/links.ts:115`** — Evento `SETTLED` con `simulated: true` en sandbox para simular liquidación de 48 h.
- **`kuota-rs/crates/kuota-server/src/routes/compat_v3_pos_agent_buyer.rs:265-283`** — *Stubs sin persistencia*: `link_reminders` devuelve `reminders: []` y `wa.me/` genérico; `link_refund` siempre devuelve `APPROVED` sin tocar DB ni pasarela; `link_dispute` devuelve `OPEN` sin persistir.
- **`kuota-rs/crates/kuota-server/src/routes/compat_v3_pos_agent_buyer.rs:427-429`** — *Stub no-op*: `dev_settle_pending` (montado en `/api/v1/dev/settle-pending` **sin guarda de entorno `is_prod`**) devuelve `{ ok: true, settled: 0 }`.
- **`kuota-rs/crates/kuota-server/src/routes/compat_merchant_v2.rs:1151-1261`** — *Parcial/Stubs*: `get_settlements` hardcodea `destination_account: "BCP · CCI 002-•••••-011"`; `export_settlements_csv` devuelve `count: 0` y CSV solo con cabecera; `get_kuota_invoices` devuelve `items: []`; `cancel_pending_settlement` devuelve `{ cancelled: true }` sin persistir.

### 4.2 Crédito, BNPL y Cashback
- **`backend/src/routes/credit.routes.ts:16,389`** — En `POST /credit/purchases`, el cargo del enganche vía Openpay es mock en sandbox; `installments/:id/pay` y `purchases/:id/settle` solo operan en sandbox (bloqueados con `409 PAYMENT_GATEWAY_REQUIRED` fuera de sandbox).
- **`backend/src/routes/phase4.routes.ts:662-664`** — Pago directo BNPL bloqueado fuera de sandbox (`503 REPAYMENT_GATEWAY_NOT_CONFIGURED`).
- **`kuota-rs/crates/kuota-server/src/routes/compat_v3_pos_agent_buyer.rs:1561-1686`** — *Stubs hardcodeados (cuando `KUOTA_FEATURE_CREDIT` está activo)*:
  - `phase4_summary` (`:1561`) devuelve `cashback: 1250`, `bnpl: 150000`, `credit.limit: 300000`, `score: 710` fijos.
  - `get_cashback` (`:1581`) devuelve balance fijo `1250`, `settlement_account: "BCP · CCI 002-•••••-011"` y `ledger: []`.
  - `get_network_suppliers` (`:1590`) devuelve 1 proveedor hardcodeado (`sup_textil_01`).
  - `get_my_supplier` (`:1613`) devuelve objeto fijo y está montado tanto en `GET` como en `PUT` (`mod.rs:323`).
  - `get_bnpl` (`:1630`), `get_credit_line` (`:1648`), `get_credit_levels` (`:1657`, solo 3 niveles vs 6 en Express), `get_credit_score` (`:1665`, fijo `710`), `get_active_credit_purchase` (`:1669`, `null`).
  - **`simulate_credit` (`:1673-1686`)**: *Discrepancia crítica de negocio* — calcula `down = 20%`, sin interés y `tea_pct: 28.0` fijo, frente a Express (`credit.routes.ts:26,152-182`) que aplica `INTEREST_RATE = 0.055` plano sobre 3 cuotas quincenales (TEA ≈ 102 % / tope BCRP 114.68 %).
- **`kuota-rs/crates/kuota-server/src/routes/mod.rs:325-332`** — `buyer_simple_ok` (no-op `{ ok: true }`) montado en `/merchants/me/cashback/withdraw`, `/merchants/me/bnpl/orders`, `.../pay`, `.../convert`, `/credit/scoring/signals`, `/credit/purchases`, `/credit/installments/{id}/pay`, `/credit/purchases/{id}/settle`.

### 4.3 ERP / Bsale / Catálogo / Tienda / Comprador
- **Bsale:** **0 mocks / 0 referencias** en todo el repositorio. `backend/src/services/merchantErp.service.ts` usa PostgreSQL real.
- **`kuota-rs/crates/kuota-server/src/routes/compat_merchant_v2.rs:287,347,603,1518,1830-1860,2072-2185`** — *Stubs no-op / fijos*:
  - `save_product_interest` (`:287`), `cancel_subscription` (`:347`), `activate_sales_profile` (`:603`) no persisten.
  - `remind_receivable` (`:1518`) devuelve `delivered: false` y `wa.me/` vacío.
  - `get_notifications_inbox` (`:2072`), `mark_notification_read` (`:2076`, también montado en `/notifications/seen`), `get/save_notification_prefs` (`:2080,2097`, taller `ws_gamarra_01` fijo), `get/update_payment_limits` (`:2114,2130`, `DELETE /limits/pending` reutiliza `get_payment_limits`), `get_payment_devices` (`:2146`, `dev_current` fijo), `revoke_payment_device` (`:2160`), `get_payment_alerts` (`:2164`), `listener_telemetry` (`:2168`, `GET` y `POST` iguales, ceros fijos), `register_push_token` (`:2179`, devuelve `fcm_configured: true` fijo), `get_push_status` (`:2183`, `fcm_configured: true`, `active_devices: 1` fijo).
- **`kuota-rs/crates/kuota-server/src/routes/compat_v3_pos_agent_buyer.rs:830,847,894,1516-1556`** — *Stubs no-op / fijos*:
  - `publish_or_pause_store` (`:830`) devuelve `{ status: "LIVE", paused: false }` fijo (sirve tanto `/publish` como `/pause` sin modificar DB).
  - `store_delivery_methods` (`:847`) devuelve lista fija en `GET` y `PUT`.
  - `upload_store_media` (`:894`) devuelve el mismo `image_base64` como `media_url` sin subir a storage.
  - `buyer_simple_ok` (`:1516`) y `buyer_empty_list` (`:1520`) montados en **~26 rutas** de tienda/órdenes/reembolsos/MCP/comprador (`mod.rs:212-231, 279-307`), incluyendo aceptar/rechazar/enviar/entregar órdenes, confirmar entrega, cancelar, calificar, reembolsos, revocar mandatos y `POST /buyer/logout` (**no invalida la sesión en el servidor**).
  - `buyer_mandates` (`:1540`) devuelve `[]` y `create_buyer_mandate` (`:1544`) genera mandato efímero sin persistir.
- **`kuota-rs/crates/kuota-server/src/routes/compat_auth.rs:1639-1685`** — *Geolocalización y stats hardcodeados*: `geo_ip_lookup`, `geo_reverse` y `geo_search` devuelven siempre `"La Victoria", "Lima"` (`-12.0645, -77.0142`). `kyc_sunat_stats` devuelve `{ "provider": "DECOLECTA", "status": "ONLINE" }` fijo.
- **`kuota-rs/crates/kuota-server/src/routes/compat_merchant_v2.rs:125`** — Ruta `POST /api/v1/merchants/me/sales/ocr` está mapeada directamente a `create_manual_sale` (sin OCR real en Rust).
- **`kuota-rs/crates/kuota-server/src/db.rs:493`, `security.rs:187`** — Fallbacks legítimos de migración 0066 e hidratación en frío hacia PostgreSQL.

### 4.4 KYC / Biometría / Integridad / RENIEC
- **`kuota-rs/crates/kuota-server/src/routes/compat_auth.rs:1626-1637` + `mod.rs:83-90`** — **`biometric_stub_ok`**: 8 rutas (`/auth/biometric/enroll/{start,complete}`, `/login/{challenge,verify}`, `/revoke`, `/biometric-key`, `/biometric-challenge`, `/biometric-verify`) devuelven **siempre `{ ok: true, enrolled: true, biometricToken: ... }`** sin validar clave EC P-256 ni firma ni sesión. *(Riesgo de seguridad crítico si algún flujo confía en `biometricToken` de Rust).*
- **`kuota-rs/crates/kuota-server/src/routes/compat_auth.rs:1616-1624`** — **`verify_integrity`**: solo lee `body["rooted"]` del propio cliente (sin verificar token Play Integrity con Google).
- **`kuota-rs/crates/kuota-server/src/routes/compat_auth.rs:510,628`** — Proveedor `"DEMO"` para onboarding KYC cuando `!didit_live()` y `sandbox=true` (bloqueado con `503` si `!sandbox`).
- **`kuota-rs/crates/kuota-server/src/routes/kyc.rs:506-520,746-750`** — En sandbox local, `lookup_reniec_dni` devuelve personas deterministas (`"CIUDADANO DEMO KUOTA PERU"`) y `start_my_kyc` devuelve `provider: "SANDBOX"`. Bloqueados fuera de sandbox.
- **`kuota-rs/crates/kuota-server/src/routes/kyc.rs:167-168`** — Si el `face-worker` no responde, registra `model_id: "UNAVAILABLE"` / `detector_id: "UNAVAILABLE"` (no bloquea KYC).
- **`backend/src/services/faceMatch.service.ts:234-324`** — Degradación limpia a `FACE_UNAVAILABLE` ante errores de DeepFace / worker.
- **`backend/src/routes/onboarding.routes.ts:599-612`** — Modo `DEMO` de KYC solo fuera de producción.

### 4.5 SUNAT / Facturación Electrónica
- **`backend/src/integrations/sunatBilling.ts:3,29,35,104-116,166-200`** — Fallback a **`COMPROBANTE_INTERNO`** (`sunat_accepted: false`, `is_internal: true`) cuando no hay credenciales Nubefact OSE (ni propias del comercio ni globales) o ante error HTTP/red. Etiquetado explícitamente en HTML (`COMPROBANTE INTERNO · SIN TIMBRADO OSE/SUNAT`).
- **`backend/src/services/sunat.service.ts:479-500`** — Fallback a scraper Python local (`scrapers/scrap-sunat/venv/Scripts/python.exe`, solo Windows local; en Linux/Railway no existe y retorna `null`).
- **`backend/src/scripts/seed_more_rucs.ts:83`** — Script de seed (no runtime): fallback a registro verificado tras 422.
- **`kuota-rs/crates/kuota-server/src/routes/compat_merchant_v2.rs:1136-1149`** — **`get_boleta_html`** devuelve un HTML mínimo con solo el `id` (sin RUC, monto, IGV ni hash) y **`resend_boleta`** devuelve `{ sent: true, whatsapp_url: "https://wa.me/", delivery_provider: "META_CLOUD" }` sin enviar ningún mensaje.

### 4.6 Mensajería / OTP / WhatsApp / CX Voz
- **`backend/src/integrations/messaging.ts:192-200,489-497`** — Cuando faltan credenciales de Meta Cloud API o Twilio SMS, devuelven `{ delivered: false, provider: 'SANDBOX', simulated: true }`. En producción, los handlers de OTP verifican `!delivery.delivered || delivery.simulated` y responden `502 OTP_DELIVERY_FAILED`.
- **`kuota-rs/crates/kuota-server/src/routes/compat_auth.rs:270-274`** — `send_otp` expone `simulated: !delivered` (y `dev_code` **solo** si `!is_prod`). En prod sin `whatsapp_live()` devuelve `502 OTP_DELIVERY_FAILED`.
- **`kuota-rs/crates/kuota-server/src/routes/whatsapp.rs:349-364`** — Si llega un webhook Meta cuyo `phone_number_id` no coincide con ningún comercio, hace fallback a **`mer_gamarra_01`** o al primer comercio en memoria.
- **`kuota-rs/crates/kuota-server/src/routes/whatsapp.rs:572-607`** — **`simulate_inbound`** (`POST /api/v1/agent/simulate-inbound`) **no tiene guarda `!state.config.is_prod`** (solo exige sesión merchant).
- **`kuota-rs/crates/kuota-server/src/routes/compat_v3_pos_agent_buyer.rs:554-699`** — *Stubs parciales del agente*: `agent_whatsapp_quick_connect` devuelve código fijo `"849201"`; `agent_whatsapp_test` no envía mensaje real (solo devuelve `whatsapp_url`); `agent_meta_signup_config` devuelve `configured: false`; `agent_takeover_or_msg` devuelve `{ delivered: true, delivery_provider: "RUST_ENGINE" }` sin persistir ni enviar; `agent_payments` devuelve `data: []`; `agent_meta_signup/exchange`, `agent/meta-cloud`, `agent/payments/{id}/cancel`, `agent/charge` apuntan a `buyer_simple_ok`.
- **`kuota-rs/crates/kuota-server/src/routes/compat_merchant_v2.rs:1328-1355`** — `save_daily_close_settings` no persiste; `send_daily_close_now` devuelve `{ sent: true, report: {} }` sin enviar.
- **`kuota-rs/crates/kuota-server/src/routes/cx.rs:89-151,327-360`** — `create_call` simula transcripción inicial local ("Rocki Voice AI"); `mint_livekit_token` usa `"devkey_kuota_cx_rust"` y `session_secret` como fallback si faltan `LIVEKIT_API_KEY`/`SECRET`.

### 4.7 IA / Lens / Visión de Vouchers
- **`backend/src/services/agentBrain.service.ts:643-681,1376-1388`** — Fallback legítimo Gemini → OpenAI → motor local determinístico.
- **`backend/src/services/buyerAiAgent.service.ts:3,517`** — Fallback legítimo Gemini 2.5 Flash Audio → Whisper / conversacional semántico.
- **`backend/src/services/voucherVision.service.ts:77,287,363-379`** — Si no hay API key de visión (Gemini/OpenAI), hace fallback a `CAPTION_FALLBACK` (regex sobre texto/caption + SHA-256).
- **`kuota-rs/crates/kuota-server/src/routes/compat_v3_pos_agent_buyer.rs:636-672`** — `agent_brain_test` no llama a Gemini aunque `engine` reporte `"GEMINI"` cuando existe `gemini_api_key`: siempre ejecuta matching léxico local.

### 4.8 Frontend (`frontend/src`)
- **`frontend/src/demo/mock.ts` (+ `main.tsx`, `recorded.json`, `recorded2.json`)** — Backend mock completo para build de demo. Verificado **0 imports** desde el resto de `frontend/src/**`.
- **`frontend/src/api/client.ts:465`** — Comentario y tipo `'DIDIT' | 'DEMO'` para verificación KYC en dev.
- **`frontend/src/screens/v3/BuyerAgenticHome.tsx:1353,1360`** — Botón `"Simular pago aprobado (Sandbox Yape / 360 Pay)"` (debe permanecer condicionado a modo sandbox).
- **`frontend/src/screens/v3/Phase4HubScreen.tsx:99,848-866`** — Estado `simulation` (legítimo: simulador de cuotas, no es mock).
- **`frontend/src/components/KycDocumentScanner.tsx:102,143,181,408`**, **`plugins/kuotaFiles.ts:48`**, **`HomeScreen.tsx:450-502`**, **`AppUpdateOverlay.tsx:25`**, **`ProfileScreen.tsx:248`**, **`BuyerAgenticHome.tsx:406`** — Fallbacks legítimos de UX/cámara/imágenes/descarga.
- **`kuota-rs/crates/kuota-web/src/views/cx.rs:104`** — UI `"Simular llamada SIP / LiveKit WebRTC"` (vista WASM).

### 4.9 Android (`frontend/android/app/src`)
- **`frontend/android/app/src/main/java/pe/kuota/app/KuotaRustBridge.kt:25,44-46,69`** — Fallback a Kotlin (`"kotlin-fallback"`) si `libkuota_android_jni.so` no logra cargarse o lanza excepción.
- **`frontend/android/app/src/main/java/pe/kuota/app/KuotaNotificationService.kt:377`** — Invoca `KuotaRustBridge` con fallback seguro a Kotlin.
- **`frontend/android/app/src/main/java/pe/kuota/app/KuotaNotificationsPlugin.kt:363,461`** — Fallbacks legítimos de Intents de configuración de Android.
- Tests de plantilla Capacitor sin tocar: `androidTest/.../ExampleInstrumentedTest.java`, `test/.../ExampleUnitTest.java`.

---

## 5. Revisión de invariantes: `#![forbid(unsafe_code)]` y riesgos `float` en montos

### 5.1 `#![forbid(unsafe_code)]` por crate

| Crate / Archivo | `#![forbid(unsafe_code)]` | Observaciones |
| --- | :---: | --- |
| `kuota-core/src/lib.rs` | Sí | 0 bloques `unsafe`. |
| `kuota-crypto/src/lib.rs` | Sí | 0 bloques `unsafe`. |
| `kuota-server/src/lib.rs` | Sí | 0 bloques `unsafe` (solo texto `'wasm-unsafe-eval'` en CSP en `security.rs:107` y string en `archify.rs:72,258`). |
| `kuota-server/src/main.rs` | Sí | 0 bloques `unsafe`. |
| `kuota-web/src/lib.rs` | Sí | 0 bloques `unsafe` (crate librería WASM, no tiene `main.rs`). |
| `kuota-face-worker/src/lib.rs` & `main.rs` | Sí | Adicional verificado: ambos prohíben `unsafe`. |
| `kuota-android-jni/src/lib.rs` | No *(esperado)* | Contiene 12 exports FFI `#[unsafe(no_mangle)]` (`lines 74–208`) exigidos por Rust 2024 para JNI. |

### 5.2 Riesgos de punto flotante (`f32` / `f64` / JS decimal) en montos

> Los cálculos centrales de comisión KuotaPay en **`kuota-core/src/pricing.rs`** (sin apariciones de `f32`/`f64`) y **`backend/src/security/pricing.ts:21-22,169`** (bps enteros con `Math.ceil((amountCents * feeBps) / 10_000)`) ya operan en **enteros (céntimos)**. A continuación se listan los puntos donde aún interviene punto flotante en montos (excluyendo formateo visual `cents / 100` y bisección de TEA en `credit.routes.ts:38-51`).

#### Rust (`kuota-rs/crates/**`)
| Archivo:Línea | Uso | Riesgo |
| --- | --- | --- |
| `kuota-core/src/notification.rs:92-96` | `normalized.parse::<f64>()` → `(parsed * 100.0).round() as i64` | Bajo-medio (redondeo IEEE-754 en parseo de montos de notificaciones Yape/Plin; ideal parsear enteros+2 decimales como texto). |
| `kuota-core/src/reconciliation.rs:80-84` | `normalized.parse::<f64>()` → `(val * 100.0).round() as i64` | Bajo-medio (parseo de vouchers OCR/CSV con `f64`). |
| `kuota-server/src/routes/landing.rs:178-183` | `pub monto: Option<f64>` → `(monto_soles * 100.0).round() as i64` | Bajo (solo calculadora SSR informativa). |
| `kuota-web/src/views/{buyer.rs:55-56, lens_kyc.rs:74, merchant.rs:164,192,449, studio.rs:33}` | `parse::<f64>() * 100.0` → `.round() as i64` | Bajo-medio (inputs de usuario en WASM; un parseo decimal exacto evitaría edge cases). |
| *(No monetarios — OK)* | `domain.rs:292-297`, `config.rs:113-114`, `db.rs:536-541`, `kuota-face-worker/**`, `lens.rs:353`, `office.rs:475,483` | Scores faciales (`cosine_score`), umbrales, latencias p95, alineación de imagen y confianza OCR. |

#### Backend Express (`backend/src/**`)
| Archivo:Línea | Expresión / patrón | Riesgo |
| --- | --- | --- |
| `backend/src/integrations/pay360.ts:52,60,63` | `solesToCents`, `Math.round(amountCents * 0.01)`, `Math.round(kuotaFeeCents * 0.18)` | **Medio** — usa `Math.round` decimal (`0.01`/`0.18`) en lugar de `security/pricing.ts` (`Math.ceil` con bps enteros): puede divergir en 1 céntimo. |
| `backend/src/integrations/sunatBilling.ts:95,224` | `Number((total / 1.18).toFixed(2))` | **Medio** — división flotante para base imponible/IGV en boletas Nubefact (en contraste con aritmética entera en céntimos). |
| `backend/src/routes/credit.routes.ts:152,156,158,311,327-331` | `Math.round(financedCents * INTEREST_RATE)` (`0.055`), `Math.round((total_cents * downPaymentPct) / 100)` | Medio — consistente gracias al ajuste en la última cuota, pero `0.055` es `f64`. |
| `backend/src/routes/phase4.routes.ts:144,164,543,548-549,677,726` | `* 0.05`, `* 0.25`, `discountPct / 100` con `Math.round`/`Math.floor` | Medio — intereses BNPL y descuentos de red usando float. |
| `backend/src/services/cashback.service.ts:17,82` | `Math.round(amountCents * MARKET_POS_BENCHMARK_RATE)`, `(refunded / original) * fullCashback` | Bajo-medio — cashback y clawback proporcional. |
| `backend/src/routes/paymentLink.routes.ts:615` | `Math.round((reqAmount / Number(link.amount_cents)) * Number(link.fee_cents))` | Medio — reverso de comisión en reembolsos parciales; mejor multiplicar primero en enteros (`BigInt` o `(reqAmount * fee) / amount`). |
| `backend/src/services/dailyClose.service.ts:204` | `Math.round(posGrossToday * 0.99)` | Bajo (estimado visual, pero ignora comisión mínima de S/ 4.50 + IGV). |
| `backend/src/routes/store.routes.ts:233`, `security/webhook.ts:439`, `agenticCommerce.service.ts:769`, `reconciliation.service.ts:501`, `merchantErp.service.ts:413` | `Math.round(x - x / 1.18)` / `Math.round(x / 1.18)` | Bajo-medio — inconsistencia de redondeo vs Rust (`(sales_total * 18) / 118` en `compat_merchant_v2.rs:1856`). |
| Entradas externas `soles * 100`: `agent/merchantTools.ts:287,352,464,681`, `agentProtocol.routes.ts:796`, `legal.routes.ts:592,602`, `mcpOAuth.routes.ts:535-536`, `opsPage.routes.ts:529`, `reconciliation.routes.ts:48,87,144`, `store.routes.ts:762`, `webhook.routes.ts:283`, `aiProductScanner.service.ts:1321,1359,1438,1456`, `voucherVision.service.ts:327` | `Math.round(Number(x) * 100)` | Bajo (mitigado por `Math.round`, aunque `Number()` en strings malformados requiere validación `Number.isFinite`). |
| `backend/src/services/aiProductScanner.service.ts:554` | SQL `ROUND((... * 0.65) + (... * 0.35))::int` | Bajo (mediana de precio referencial). |
| `backend/src/routes/agenticLandingPage.routes.ts:1054,1064,1081-1082` | JS inline de calculadora en landing | Bajo (solo marketing/simulador cliente). |

---

## 6. Deuda menor / hallazgos fuera de alcance de S1–S9 (no arreglar de paso)

1. **CORS abierto en Rust:** `kuota-rs/crates/kuota-server/src/lib.rs:21-24` usa `CorsLayer::new().allow_origin(Any).allow_methods(Any).allow_headers(Any)` mientras que Express valida `KUOTA_CORS_ORIGINS` estricto en producción (`internal.routes.ts:696-700`).
2. **Endpoints dev/simulación en Rust sin guarda `!state.config.is_prod`:**
   - `/api/v1/dev/settle-pending` (`mod.rs:206`, `compat_v3_pos_agent_buyer.rs:427`) — es no-op hoy, pero no está oculto en producción.
   - `/api/v1/agent/simulate-inbound` (`mod.rs:253`, `whatsapp.rs:572-607`) — solo exige sesión merchant; en prod permite inyectar mensajes simulados en el bot.
   - `/api/v1/auth/biometric*` (`mod.rs:83-90`, `compat_auth.rs:1626-1637`) — devuelve `ok: true` y un `biometricToken` sintético sin validar firma.
   - `/api/v1/auth/integrity/verify` (`compat_auth.rs:1616-1624`) — confía en `body["rooted"]` enviado por el cliente.
3. **Fallback a `mer_gamarra_01` en webhook WhatsApp Rust:** `kuota-rs/crates/kuota-server/src/routes/whatsapp.rs:349-364` asigna mensajes sin `phone_number_id` coincidente a `mer_gamarra_01` o al primer comercio en memoria (en `security/auth.ts:63` de Express todavía sobrevive un comentario obsoleto sobre "fallback demo mer_carlos", aunque el código actual ya no hace fallback a `mer_carlos`).
4. **Rutas de escritura Rust conectadas a handlers de lectura o no-op:**
   - `DELETE /merchants/me/payments/limits/pending` → `get_payment_limits` (`mod.rs:172`)
   - `PUT /merchants/me/network/my-supplier` → `get_my_supplier` (`mod.rs:323`)
   - `PUT /store/me/delivery` → `store_delivery_methods` (`mod.rs:214`)
   - `POST /merchants/me/sales/ocr` → `create_manual_sale` (`mod.rs:125`)
   - `POST /store/me/pause` → `publish_or_pause_store` (siempre retorna `LIVE`, `paused: false`) (`mod.rs:210`)
   - `POST /buyer/logout` → `buyer_simple_ok` (no revoca token en servidor) (`mod.rs:285`)
   - `POST /merchants/me/notifications/seen` → `mark_notification_read` (`mod.rs:170`)
5. **Divergencia de fórmulas fiscales e interés entre Express y Rust:**
   - IGV en Express usa `Math.round(x - x / 1.18)` vs Rust `(sales_total * 18) / 118` (`compat_merchant_v2.rs:1856`).
   - `pay360.ts` usa `Math.round` decimal (`0.01`, `0.18`) vs `security/pricing.ts` y `kuota-core::pricing` que usan `Math.ceil`/bps enteros.
   - `simulate_credit` en Rust (20% inicial, 28% TEA sin interés) vs `credit.routes.ts` en Express (5.5% plano, ~102% TEA, 6 niveles).
6. **Fuga de estado de negocio hardcoded en respuestas Rust:** `destination_account: "BCP · CCI 002-•••••-011"` en `get_settlements` (`compat_merchant_v2.rs:1174`) y `get_cashback` (`compat_v3_pos_agent_buyer.rs:1586`), `fcm_configured: true` fijo en `register_push_token`/`get_push_status` (`compat_merchant_v2.rs:2179-2185`), y `verification_code: "849201"` fijo en `agent_whatsapp_quick_connect` (`compat_v3_pos_agent_buyer.rs:571`).
7. **Scraper SUNAT local solo Windows:** `backend/src/services/sunat.service.ts:489` apunta a `scrapers/scrap-sunat/venv/Scripts/python.exe` (inexistente en contenedores Linux; degrada silenciosamente a `null`).
8. **CSP `unsafe-inline` / `wasm-unsafe-eval` en `kuota-server`:** `kuota-rs/crates/kuota-server/src/security.rs:107` incluye `'unsafe-inline'` en `script-src` (mientras `webAppPage.routes.ts:15` en Express no lo incluye).
9. **Tests de plantilla Android sin adaptar:** `ExampleInstrumentedTest.java` y `ExampleUnitTest.java` bajo `com.getcapacitor.myapp`.
10. **Recuperación de PIN y OTP en Rust sin fallback Twilio SMS:** `compat_auth.rs:239-252` solo intenta `deliver_otp_whatsapp` (a diferencia de Express `messaging.ts`, que soporta WhatsApp + Twilio SMS con presupuesto diario).
