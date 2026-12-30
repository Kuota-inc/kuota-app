# Decisiones de Lanzamiento — Kuota Modo Lanzamiento (Frentes 1–6)

Bitácora de todas las decisiones conservadoras tomadas durante la preparación de lanzamiento para los primeros 12 comercios reales (rama `lanzamiento-frentes-1-6`, base `origin/main` @ `f6185de`).

## Aviso de límite honesto (Identidad Nivel 1)

> El nivel 1 no prueba que la persona esté viva frente a la cámara. Una foto del DNI puede superarlo. Por eso el nivel 1 no puede pedir crédito ni cobrar por encima de los topes básicos.

---

## Registro de decisiones por frente

### Frente 1 · Cerrar el simulador de pagos

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/src/security/config.ts`, `backend/src/app.ts`, `backend/src/routes/webhook.routes.ts`, `backend/src/routes/paymentLink.routes.ts`, `backend/src/routes/payPage.routes.ts`, `backend/src/routes/public.routes.ts`, `backend/src/routes/credit.routes.ts`, `backend/src/routes/phase4.routes.ts`, `backend/src/routes/store.routes.ts`, `frontend/src/api/payments.ts`, `frontend/src/screens/pay/PayPage.tsx`, `kuota-rs/crates/kuota-server/src/config.rs`, `kuota-rs/crates/kuota-server/src/routes/health.rs`, `kuota-rs/crates/kuota-server/src/routes/payments.rs`, `kuota-rs/crates/kuota-server/src/routes/store.rs`  
  **Decisión:** Evaluar `isProdEnv()`, `isSandboxBlocked()` y `isSandboxActive()` de forma dinámica sobre `process.env.NODE_ENV` y `process.env.KUOTA_SANDBOX`. Cuando `NODE_ENV=production` y `KUOTA_SANDBOX=1`, el proceso no aborta abruptamente ni habilita simulación: arranca en modo degradado, registra un evento `critical` (`sandbox_blocked_in_production`), expone `sandbox_blocked: true` y HTTP `503` en `/api/v1/health/deep` (con `payments_live = pay360Enabled() && isPay360Production()`), y rechaza con `503 SANDBOX_BLOCKED` toda ruta que cree o marque pagos (`payPage`, webhooks, sandbox, payment-links, cuotas, BNPL, órdenes auto-pagadas).  
  **Motivo:** Evita que una mala configuración de entorno en producción deje un simulador abierto capaz de marcar links como pagados sin transferencia real, y preserva la capacidad de inspeccionar `/api/v1/health/deep` para diagnóstico inmediato.

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/src/routes/paymentLink.routes.ts`, `backend/src/routes/payPage.routes.ts`, `backend/src/routes/public.routes.ts`, `frontend/src/screens/pay/PayPage.tsx`  
  **Decisión:** Exigir confirmación verificada en `payments` (`status = 'SUCCESS'`) antes de devolver `LINK_ALREADY_PAID` con `verified: true` (y en órdenes 360pay exigir `order_payments.status IN ('PAID','SETTLED')` con `paid_at` presente para `payment_verified: true`). El banner de modo simulado (`data-sandbox-banner="true"`) solo se renderiza cuando `sandbox === true` (siempre `false` en producción).  
  **Motivo:** Garantiza que `/pay/:token` y `/pay/order/:orderId` jamás muestren «pagado» por un estado huérfano sin webhook firmado ni respuesta real de 360pay.

### Frente 2 · OTP honesto y topes de SMS

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/src/integrations/messaging.ts`, `backend/src/services/otpGuard.service.ts`, `backend/migrations/0070_otp_send_log.sql`, `kuota-rs/migrations/0070_otp_send_log.sql`, `backend/src/routes/onboarding.routes.ts`, `backend/src/routes/security/pinRecovery.routes.ts`, `backend/src/routes/security/biometric.routes.ts`  
  **Decisión:** Cambiar `MessagingResult` para incluir `simulated: boolean` y `error_code?: number | string`. Cuando Meta o Twilio no están configurados fuera de producción, devolver `{ delivered: false, provider: 'SANDBOX', simulated: true, error_code: 'SIMULATED_SANDBOX' }`; en producción devolver `{ delivered: false, simulated: false, error_code: 'PROVIDER_NOT_CONFIGURED' }`. Mover la inserción en `phone_otps` **después** de `sendOtpMessage`: si en producción no hubo entrega real (`!delivered || simulated`), responder `502 OTP_DELIVERY_FAILED` sin insertar en `phone_otps` ni abrir sesión de registro.  
  **Motivo:** Evita falsos positivos de entrega y sesiones huérfanas cuando un proveedor de mensajería falla o falta configurar credenciales en producción.

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/src/integrations/messaging.ts`, `backend/src/services/otpGuard.service.ts`  
  **Decisión:** Apagar el respaldo automático a SMS por defecto (`WHATSAPP_OTP_SMS_FALLBACK=0`). Solo permitir fallback a SMS cuando `WHATSAPP_OTP_SMS_FALLBACK=1` **y** el error de WhatsApp es un fallo transitorio/de entrega, jamás en errores de configuración o códigos Meta `190`, `132001`, `131047` o `100` (eliminando también el fallback silencioso a texto plano ante `132001`). Aplicar topes contra `otp_send_log`: 60 s por teléfono, 5/h por teléfono, 10/día por teléfono, `KUOTA_OTP_GLOBAL_DAILY_CAP` (default `2000`) y presupuesto diario SMS `KUOTA_SMS_DAILY_BUDGET_USD` (default USD `5.00`, costo unitario conservador USD `0.06` = `60_000` micros por SMS real contabilizado en `otp_send_log.cost_usd_micros`), alertando al webhook de operaciones al alcanzarlo.  
  **Motivo:** Impide disparar costos de SMS por bucles de reintento o errores de configuración de plantilla/token de Meta.

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/test/level1Readiness.test.ts`, `backend/test/pinRecoveryOtp.test.ts`, `backend/test/v2.test.ts`, `backend/test/v3.test.ts`  
  **Decisión:** Actualizar las 4 pruebas existentes que asumían `delivered: true` en modo `SANDBOX` o enviaban dos OTP al mismo número en menos de 60 s, para verificar el contrato honesto (`delivered: false`, `simulated: true`, `provider: 'SANDBOX'`).  
  **Motivo:** Alinear la suite de regresión al nuevo contrato sin ocultar la simulación.

### Frente 3 · Identidad en dos niveles y límites que la respeten

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/migrations/0071_identity_level.sql`, `kuota-rs/migrations/0071_identity_level.sql`, `backend/src/security/limits.ts`, `backend/src/services/identityLevel.service.ts`, `backend/src/routes/paymentLink.routes.ts`, `backend/src/routes/credit.routes.ts`, `backend/src/services/kyc.service.ts`, `backend/src/routes/merchantV2.routes.ts`, `backend/src/routes/merchant.routes.ts`, `backend/src/routes/internal.routes.ts`, `backend/src/routes/providerPayments.routes.ts`, `backend/src/db/seed.ts`, `docs/IDENTIDAD-NIVELES.md`  
  **Decisión:** No modificar `backend/src/security/auth.ts` (archivo excluido por política); extender localmente el tipo en `limits.ts` (`MerchantWithIdentity`) aprovechando que `getMerchant` hace `SELECT *`. Crear columna `identity_level SMALLINT NOT NULL DEFAULT 0 CHECK (identity_level IN (0, 1, 2))` en `merchant_profiles` y `provider_profiles` con backfill (`APPROVED` → 2, `IN_PROGRESS` → 1, resto → 0). Hacer que `tierOf` lea únicamente `identity_level`: Nivel 0 (`UNVERIFIED`, límite 0, bloqueado con `403 IDENTITY_LEVEL_REQUIRED`), Nivel 1 (`BASIC`, hasta S/ 1,000/op y S/ 3,000/día, sin crédito), Nivel 2 (`EXTENDED`, hasta S/ 5,000/op y S/ 20,000/día, habilita crédito cuando la bandera está encendida). Exigir `identity_level = 2` en `credit.routes.ts` (`403 IDENTITY_LEVEL_2_REQUIRED`). En `seed.ts`, sembrar `mer_carlos` en Nivel 1 (`BASIC`) y `prov_donlucho` en Nivel 2 (`EXTENDED`) solo fuera de producción.  
  **Motivo:** Evita que un registro sin verificar pueda emitir cobros o pedir crédito, y mantiene una frontera auditable y honesta entre verificación documental pasiva (Nivel 1) y prueba de vida + RUC + titularidad bancaria (Nivel 2).

### Frente 4 · Topes de gasto por servicio

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/migrations/0072_usage_counters.sql`, `kuota-rs/migrations/0072_usage_counters.sql`, `backend/src/services/usageGuard.service.ts`, `backend/src/services/opsAlert.service.ts`, `backend/src/integrations/messaging.ts`, `backend/src/integrations/geminiPool.ts`, `backend/src/integrations/didit.ts`, `backend/src/services/agentMessaging.service.ts`, `backend/src/services/agentBrain.service.ts`, `backend/src/services/voucherVision.service.ts`, `backend/src/security/guards.ts`, `backend/src/routes/internal.routes.ts`, `backend/src/app.ts`  
  **Decisión:** Persistir contadores diarios UTC (`YYYY-MM-DD`, consistente con `diditGuard.ts`) en `usage_counters (merchant_id, service, day, count, cost_usd_micros, alerted_80, updated_at)` para `WHATSAPP`, `GEMINI`, `DIDIT` y `SMS`. Incrementar y validar el tope **antes** de ejecutar `fetch()`, devolviendo HTTP `429` cuando se supera el tope del comercio o el global (`KUOTA_CAP_WHATSAPP_DAY` default 2,000; `KUOTA_CAP_GEMINI_DAY` default 3,000; `KUOTA_CAP_DIDIT_DAY` default 100; `KUOTA_CAP_SMS_DAY` default 100). Disparar una única alerta diaria al webhook operativo (`KUOTA_OPS_ALERT_WEBHOOK_URL`) al alcanzar el 80 % del tope. Cuando el comercio usa sus propias credenciales (`agent_configs.meta_phone_number_id` o `ai_api_key_enc`), no consumir cuota ni costo de plataforma; si usa credenciales de plataforma (o cae al pool de plataforma), contabilizar contra `merchant_id`. Habilitar `X-Admin-Token` (junto a `Authorization: Bearer`) en `requireAdmin` para `GET /api/v1/internal/costs` y exponer `usage_today` en `/api/v1/health/deep`.  
  **Motivo:** Establece un techo duro de costo variable antes de salir a la red y visibilidad en tiempo real para operaciones.

### Frente 5 · Apagar módulos fuera de lanzamiento y comprobante interno Nubefact

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/src/security/launchFeatures.ts`, `backend/src/app.ts`, `backend/src/routes/public.routes.ts`, `backend/src/routes/webhook.routes.ts`, `backend/src/routes/merchantV2.routes.ts`, `backend/src/integrations/openpay.ts`, `backend/src/integrations/faceVision.ts`, `frontend/src/api/features.ts`, `frontend/src/screens/v2/MyProductsScreen.tsx`, `frontend/src/screens/v3/Phase4HubScreen.tsx`, `frontend/src/App.tsx`, `kuota-rs/crates/kuota-server/src/config.rs`, `kuota-rs/crates/kuota-server/src/routes/mod.rs`, `kuota-rs/crates/kuota-server/src/routes/health.rs`  
  **Decisión:** Introducir las 8 banderas `KUOTA_FEATURE_CX_VOICE`, `KUOTA_FEATURE_OPENPAY`, `KUOTA_FEATURE_OPENWA`, `KUOTA_FEATURE_FACE_MATCH`, `KUOTA_FEATURE_TIKTOK`, `KUOTA_FEATURE_OFFICE`, `KUOTA_FEATURE_ARCHIFY`, `KUOTA_FEATURE_CREDIT` con valor por defecto `0` (apagadas) en `NODE_ENV=production`. No borrar código: no montar los routers apagados y responder `503 { error: { code: "FEATURE_OFF", message } }` en español. Exponer `GET /api/v1/public/features` (con `agentic_commerce: true` siempre activo) y ocultar en el frontend los módulos apagados.  
  **Motivo:** Reduce superficie de ataque, costos y soporte durante el piloto con 12 comercios manteniendo Agentic Commerce encendido y el código intacto para futuras fases.

- **Fecha:** 2026-12-30  
  **Archivos:** `backend/migrations/0073_receipts_internal_flag.sql`, `kuota-rs/migrations/0073_receipts_internal_flag.sql`, `backend/src/integrations/sunatBilling.ts`  
  **Decisión:** Agregar columna `is_internal BOOLEAN NOT NULL DEFAULT FALSE` a `electronic_receipts` junto con trigger `BEFORE INSERT OR UPDATE` que marca `is_internal = TRUE` cuando `sunat_accepted = FALSE` o `ose_provider IN ('INTERNAL','SANDBOX')`, y devolver `{ provider: 'INTERNAL', is_internal: true, status: 'COMPROBANTE_INTERNO' }` en `emitElectronicBoleta` cuando `NUBEFACT_API_URL` está vacío.  
  **Motivo:** Permite marcar con precisión comprobantes internos incluso cuando la inserción viene de `security/webhook.ts` (archivo congelado por política), sin romper la generación de boletas ni la numeración correlativa.

### Frente 6 · Una sola fuente de verdad

- **Fecha:** 2026-12-30  
  **Archivos:** `docs/BACKEND-DE-PRODUCCION.md`, `backend/src/app.ts`  
  **Decisión:** Documentar formalmente que la app móvil apunta al backend 100 % Rust en Railway (`frontend/src/api/client.ts:20`) contra PostgreSQL 18 en Railway, mientras Express atiende solo Studio y portales web contra Supabase sin escrituras de dinero. Agregar verificación de arranque + middleware en tiempo de ejecución en Express que registra advertencia `critical` si detecta tráfico o configuración de la app móvil apuntando a Express, y bloquea con `503 EXPRESS_MONEY_WRITE_BLOCKED` cualquier escritura de dinero cuando Express corre en modo portal/Supabase (`KUOTA_EXPRESS_PORTAL_ONLY=1` o producción Vercel/Supabase).  
  **Motivo:** Previene divergencia de datos contables entre Supabase y PostgreSQL 18 de Railway sin borrar despliegues ni migrar datos en caliente.

### Backend Rust de producción (`kuota-rs`) · Punto 1 (Sandbox apagado por defecto y health fail-visible sin BD)

- **Fecha:** 2026-12-30  
  **Archivos:** `kuota-rs/crates/kuota-server/src/config.rs`, `kuota-rs/crates/kuota-face-worker/src/main.rs`, `kuota-rs/crates/kuota-server/src/state.rs`, `kuota-rs/crates/kuota-server/src/db.rs`, `kuota-rs/crates/kuota-server/src/routes/health.rs`, `kuota-rs/crates/kuota-server/src/main.rs`, `kuota-rs/crates/kuota-core/src/domain.rs`, `kuota-rs/crates/kuota-server/tests/api_e2e.rs`  
  **Decisión:** Eliminar `.unwrap_or(true)` en `KUOTA_SANDBOX` (fail-closed: `unwrap_or(false)` siempre; solo se activa fuera de producción con `KUOTA_SANDBOX=1`/`true`). Ampliar la detección de producción en `detect_is_prod` para reconocer `KUOTA_ENV`, `NODE_ENV`, `APP_ENV`, `RUST_ENV`, variables nativas de Railway (`RAILWAY_ENVIRONMENT`, `RAILWAY_ENVIRONMENT_NAME`, `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_PUBLIC_DOMAIN`), Cloud Run (`K_SERVICE`), Fly.io (`FLY_APP_NAME`) y binarios `--release` (`!cfg!(debug_assertions)`). En `AppState::initialize`, no sembrar datos demo en producción y distinguir `POSTGRESQL_POOL`, `DATABASE_MISSING`, `DATABASE_UNREACHABLE` e `IN_MEMORY_SANDBOX` (solo dev/test con sandbox explícito sin `DATABASE_URL`). Hacer que tanto `/api/v1/health` como `/api/v1/health/deep` respondan HTTP `503` con `ok: false`, `status: "UNHEALTHY"`, `database_connected: false`, `database_error` y `errors` cuando no hay base de datos, cuando PostgreSQL no responde a `SELECT 1`, cuando `migrations_applied == 0` en producción o cuando `sandbox_blocked == true`.  
  **Motivo:** En Railway (`Dockerfile.kuota-rust`), el contenedor Rust no define `NODE_ENV=production` automáticamente; antes `config.rs` dejaba `sandbox: true` por defecto y `/api/v1/health` + `/api/v1/health/deep` devolvían `200 OK` en `IN_MEMORY_SANDBOX` con `migrations_applied: 0` ocultando la falta de PostgreSQL.

### Backend Rust de producción (`kuota-rs`) · Punto 2 (Envío real de OTP, sin código fijo 123456 y topes por teléfono)

- **Fecha:** 2026-12-30  
  **Archivos:** `kuota-rs/crates/kuota-crypto/src/lib.rs`, `kuota-rs/crates/kuota-server/src/otp.rs`, `kuota-rs/crates/kuota-server/src/config.rs`, `kuota-rs/crates/kuota-server/src/state.rs`, `kuota-rs/crates/kuota-server/src/db.rs`, `kuota-rs/crates/kuota-server/src/routes/compat_auth.rs`, `kuota-rs/crates/kuota-server/tests/api_e2e.rs`  
  **Decisión:** Implementar envío HTTP real en `otp.rs` vía Meta WhatsApp Business Cloud API v21.0 (plantilla AUTHENTICATION `WHATSAPP_OTP_TEMPLATE_NAME`, por defecto `kuota_otp_auth`) con respaldo Twilio SMS apagado por defecto (`WHATSAPP_OTP_SMS_FALLBACK=0`, presupuesto diario `KUOTA_SMS_DAILY_BUDGET_USD=5`, prohibido caer a SMS ante códigos Meta `190`, `132001`, `131047`, `100`). Generar códigos de 6 dígitos con `OsRng` (`kuota_crypto::random_otp_6()`, excluyendo `"123456"`), eliminar el atajo `"123456"` en `verify_otp`, validar expiración, un solo uso y tope de 5 intentos con comparación en tiempo constante (`safe_equal`). Cuando el envío es simulado (solo fuera de producción con `KUOTA_SANDBOX=1`), reportar `delivered: false`, `simulated: true`, `provider: "SANDBOX"`; en producción sin entrega real responder `502 OTP_DELIVERY_FAILED` sin guardar OTP ni exponer `dev_code`. Aplicar topes por teléfono contra `otp_send_log` (PostgreSQL + memoria): 60 s de enfriamiento (`OTP_COOLDOWN`), 5/hora (`OTP_HOURLY_CAP`), 10/día (`OTP_DAILY_CAP`) y tope global diario (`KUOTA_OTP_GLOBAL_DAILY_CAP`, default `2000`).  
  **Motivo:** El handler `compat_auth.rs:send_otp` usado por el APK nunca enviaba mensajes reales, devolvía `dev_code` si faltaba WhatsApp y `verify_otp` aceptaba `"123456"`, lo que rompía el registro real y dejaba el OTP sin protección contra abusos.

### Backend Rust de producción (`kuota-rs`) · Punto 3 (Identidad en dos niveles, límites de cobro y bloqueo de crédito)

- **Fecha:** 2026-12-30  
  **Archivos:** `kuota-rs/crates/kuota-core/src/domain.rs`, `kuota-rs/crates/kuota-server/src/identity_limits.rs`, `kuota-rs/crates/kuota-server/src/db.rs`, `kuota-rs/crates/kuota-server/src/state.rs`, `kuota-rs/crates/kuota-server/src/routes/auth.rs`, `kuota-rs/crates/kuota-server/src/routes/compat_auth.rs`, `kuota-rs/crates/kuota-server/src/routes/payments.rs`, `kuota-rs/crates/kuota-server/src/routes/compat_v3_pos_agent_buyer.rs`, `kuota-rs/crates/kuota-server/src/routes/compat_merchant_v2.rs`, `kuota-rs/crates/kuota-server/src/routes/kyc.rs`, `kuota-rs/crates/kuota-server/src/routes/office.rs`, `kuota-rs/crates/kuota-server/src/routes/mod.rs`, `kuota-rs/crates/kuota-server/tests/api_e2e.rs`  
  **Decisión:** Replicar en Rust la regla exacta de identidad en dos niveles (`identity_level`: `0`, `1`, `2`) en `MerchantSummary` + `identity_limits.rs` (con comentario verbatim del límite honesto) sincronizada hacia `public.merchant_profiles.identity_level` (migración `0071`). Todo comercio nuevo arranca en Nivel 0 (`UNVERIFIED`, límite `0`, cobros rechazados con `403 IDENTITY_LEVEL_REQUIRED`, crédito/BNPL rechazados con `403 IDENTITY_LEVEL_2_REQUIRED`). Nivel 1 (`BASIC`) se otorga al validar DNI en RENIEC + OCR documento + selfie con anti-spoof pasivo + consentimiento Ley 29733 y permite cobrar hasta S/ 1,000/op y S/ 3,000/día, sin crédito. Nivel 2 (`EXTENDED`) exige Didit `APPROVED` + RUC validado + cuenta de abono titular (CCI) y habilita cobros ampliados (S/ 5,000/op, S/ 20,000/día) y crédito/BNPL. Reemplazar los stubs `buyer_simple_ok` en `/credit/purchases` y `/merchants/me/bnpl/orders` por handlers que exigen sesión y `identity_level = 2`.  
  **Motivo:** En `kuota-rs`, un comercio recién registrado sin KYC podía crear links de cobro y las rutas de crédito/BNPL devolvían líneas activas o `ok: true` sin validar `identity_level`.
