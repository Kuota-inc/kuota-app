The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.

<SYSTEM_MESSAGE>
[Message] timestamp=2026-12-31T21:32:29Z sender=fb8b6c4c-6e89-4caf-93ba-1a9b72a28f2d priority=MESSAGE_PRIORITY_HIGH content=# PARTE 1/2 — Catálogo de Endpoints y Matriz de Paridad Rust vs Express (`docs/plan/CATALOGO-ENDPOINTS.md`)

> Concatenar `PARTE 1/2` + `PARTE 2/2` directamente para guardar `docs/plan/CATALOGO-ENDPOINTS.md`. Base analizada: rama `stream/0-fase0-inventario`, commit `998313e` (lectura directa de fuentes; no se usó el grafo stale de `codebase-memory-mcp`).

# Catálogo de Endpoints — Paridad Rust (`kuota-server`) vs Express (`backend`)

## 1. Resumen ejecutivo, conteos exactos y método de extracción

**Método:** Inspección estática directa de `backend/src/app.ts` + todos los archivos bajo `backend/src/routes/**` (38 archivos) y `kuota-rs/crates/kuota-server/src/routes/mod.rs` + sus 21 módulos de ruta, `config.rs`, `security.rs`, `backend/src/security/features.ts` y `backend/src/security/merchantContext.ts`. Normalización de parámetros (`:param` y `{param}` → `:p`) y cruce por `(MÉTODO, RUTA_NORMALIZADA)`. No se ejecutó `npm` ni `cargo`.

| Métrica | Cantidad exacta | Desglose |
|---|---|---|
| **Express — rutas canónicas totales** | **460** | 454 registros en `backend/src/routes/**` (5 con array de 2 paths = 5 extras) + 6 rutas inline en `backend/src/app.ts` |
| **Express — set usado en cruce** | **465** | 460 canónicas + 4 alias de `publicRouter` (`/api/v1/public/{features,stats,faq,orders/:id/pay-info}`) + 1 alias `POST /api/v1/mcp` (`app.ts:266`) que coinciden con rutas Rust |
| **Rust — registros totales en `mod.rs`** | **352** | `api_v1` siempre ON (4 MB): **286** · `kyc_upload_v1` siempre ON (8 MB): **3** · condicionales flag ON: **35** (`credit`:13, `openpay`:1, `office`:10, `cx_voice`:7, `archify`:4) · wildcards `feature_off` (`503 FEATURE_OFF`): **11** (`credit`:3, `openpay`:2, `office`:1, `cx_voice`:1, `archify`:1, `openwa`:2, `tiktok`:1) · raíz (fuera de `/api/v1`): **17** |
| **Rust — handlers activos únicos** | **341** | 352 − 11 wildcards `feature_off`. En producción (`NODE_ENV`/`KUOTA_ENV`/`RAILWAY_ENVIRONMENT_NAME=production`, `KUOTA_FEATURE_*=0`): **306** activos + **11** `feature_off` = **317** entradas efectivas |
| **En AMBOS (mismo método + path norm.)** | **280** | De las cuales **>110** presentan divergencias de contrato, auth, stub o feature gate (ver columna `Divergente`) |
| **Exclusivas de Rust (Rust-only)** | **61** | Incluye 34 rutas de portales nuevos (`office`/`growth`/`contenido`/`studio`/`cx`/`archify`), 8 SSR `/landing*`, 4 `/api/v1/auth/{register,login,logout}` + `POST biometric-challenge` (Express usa `GET`), y rutas con path distinto (`webhooks/whatsapp`, `agent/simulate-inbound`, `public/complaints`, etc.) |
| **Exclusivas de Express (Express-only)** | **185** | Incluye `/api/v1/internal/*` (36), `/api/v1/providers*` + `/businesses/confirm` + `/kyc/requests*` + `/providers/payments/session` (22), `/api/v1/ucp/*` (16), `/oauth/*` + `/.well-known/oauth-*` (17), `/api/v1/store/*` extras (8), `/api/v1/webhooks/{360pay,openpay}` (2), `/api/v1/merchants/me/pay360/enroll` (1), `/api/v1/public/cashier/*` + `/caja/*` (4), `/api/v1/buyer/*` extras (6), `/api/v1/dev/*` (4), SSR/SEO/assets (32+) |
| **Wildcards `feature_off` en Rust** | **11** | Montados solo cuando la bandera `KUOTA_FEATURE_*` correspondiente está en `0` |

**Abreviaturas de Guards/Auth:**
- `pub`: sin sesión (público).
- `M`: `require_session(Merchant)` (Rust) / `getMerchantProfile(req)` (Express; exige `X-Merchant-Token`+`X-Device-Id` en prod, cae a `mer_carlos` fuera de prod).
- `reqM`: `requireMerchant` middleware estricto (Express).
- `B`: `require_session(Buyer)` (Rust) / `requireBuyer` (Express).
- `Prov`: `authProvider` (`X-Provider-Id`+`X-Provider-Token`; fuera de prod permite demo sin cabecera).
- `Adm`: `require_admin` (`X-Admin-Token`/Bearer `KUOTA_ADMIN_TOKEN` en Rust) / `requireAdmin` (+ `requireAdminRole('SUPER')` / `requireDualControl` donde se indica) en Express.
- `NOAUTH!`: handler Rust sin `require_session`/`require_admin` pese a mutar/leer estado de usuario o admin.
- `STUB`: handler Rust que devuelve JSON estático/fijo (`buyer_simple_ok`, `buyer_empty_list`, `biometric_stub_ok` o literal) sin persistencia ni lógica real.
- `B-01`: chequeo `sandbox_blocked` → `503 SANDBOX_BLOCKED_IN_PRODUCTION`.
- `B-03`: OTP honesto `502 OTP_DELIVERY_FAILED` en prod sin entrega real.
- `B-04`: `identity_level`, `otp_send_log`, `usage_counters` / `/internal/costs`.
- `f:<flag>`: montado solo si `KUOTA_FEATURE_<FLAG>=1` (en prod por defecto `0`).

---

## 2. Tabla cruzada completa — Sección A: Rutas presentes en AMBOS backends (280 + 11 wildcards `feature_off`)

| Método | Ruta completa | Rust (`archivo:línea` / guard) | Express (`archivo:línea` / auth) | Divergente (sí/no + detalle) |
|---|---|---|---|---|
| GET | `/api/v1/health` | `mod.rs:49` `health::health_ok` (`pub`) | `app.ts:299` (`pub`) | sí · Rust retorna `{ok,engine,version}` sin ping DB/503; Express hace `SELECT 1`, retorna 503 si caída + `min_app_version_code`, `db_latency_ms`, `sandbox`, `fee_bps` |
| GET | `/api/v1/health/deep` | `mod.rs:50` `health::health_deep` (`pub`) | `app.ts:326` (`pub`) | sí · B-01/B-04: Rust siempre HTTP 200 aunque `!pg_ok` o `sandbox_blocked`; omite `features`, `usage_today`, `checks` (`redis`,`fcm`,`outbox`,`mcp`), `payments_db` |
| GET | `/api/v1/public/features` | `mod.rs:51` `health::public_features` (`pub`) | `public.routes.ts:16` (`pub`, alias) | no · Flags `KUOTA_FEATURE_*` alineadas (`agentic_commerce:true`); Express también en `/api/v1/features` |
| GET | `/api/v1/public/stats` | `mod.rs:52` `health::public_stats` (`pub`) | `public.routes.ts:21` (`pub`, alias) | no (menor) · Forma de respuesta distinta (`store` en memoria vs Postgres) |
| GET | `/api/v1/public/faq` | `mod.rs:53` `health::public_faq` (`pub`) | `public.routes.ts:267` (`pub`, alias) | no |
| GET | `/api/v1/faq` | `mod.rs:54` `compat_auth::get_faq_v2` (`pub`) | `public.routes.ts:267` (`pub`) | no |
| POST | `/api/v1/legal/consents` | `mod.rs:56` `compat_auth::record_legal_consent` (`pub`) | `legal.routes.ts:424` (`pub`, rl 30/10m) | sí · Rust sin rate-limit específico (`30/10m`); persiste en docstore `legal_consents` |
| GET | `/api/v1/catalogs/business-categories` | `mod.rs:57` `compat_auth::get_business_categories` (`pub`) | `public.routes.ts:173` (`pub`) | no |
| GET | `/api/v1/catalogs/provider-categories` | `mod.rs:58` `compat_auth::get_business_categories` (`pub`) | `public.routes.ts:192` (`pub`) | sí · Rust reutiliza categorías comercio en vez de catálogo de proveedores |
| GET | `/api/v1/catalogs/seniority-ranges` | `mod.rs:59` `compat_auth::get_seniority_ranges` (`pub`) | `public.routes.ts:184` (`pub`) | no |
| GET | `/api/v1/catalogs/provider-seniority-ranges` | `mod.rs:60` `compat_auth::get_seniority_ranges` (`pub`) | `public.routes.ts:203` (`pub`) | sí · Rust reutiliza rangos comercio |
| GET | `/api/v1/geo/ip-lookup` | `mod.rs:61` `compat_auth::geo_ip_lookup` (`pub`) | `provider.routes.ts:490` (`pub`) | sí · Rust STUB fijo (`La Victoria, Lima -12.0645,-77.0142`) |
| POST | `/api/v1/geo/reverse` | `mod.rs:62` `compat_auth::geo_reverse` (`pub`) | `provider.routes.ts:405` (`pub`) | sí · Rust STUB/local vs geocoding real Express |
| GET | `/api/v1/geo/search` | `mod.rs:63` `compat_auth::geo_search` (`pub`) | `provider.routes.ts:567` (`pub`) | sí · Rust STUB/local vs búsqueda Express |
| GET | `/api/v1/kyc/business-lookup/{ruc}` | `mod.rs:64` `compat_auth::kyc_business_lookup` (`pub`) | `provider.routes.ts:52` (`pub`) | sí · Rust usa helper compat vs servicio SUNAT/cache Express |
| GET | `/api/v1/kyc/sunat-stats` | `mod.rs:65` `compat_auth::kyc_sunat_stats` (`pub`) | `provider.routes.ts:66` (`pub`) | sí · Rust estático vs query Postgres Express |
| GET | `/api/v1/auth/me` | `mod.rs:69` `auth::me` (Bearer/token) | `security/session.routes.ts:44` (token) | sí · Shape dual simplificado en Rust |
| POST | `/api/v1/auth/sessions` | `mod.rs:71` `compat_auth::create_auth_session` (`pub`) | `security/session.routes.ts:300` (`pub`, authLimiter) | sí · Rust sin authLimiter estricto ni device/refresh tables Postgres |
| POST | `/api/v1/auth/sessions/from-device` | `mod.rs:72` `compat_auth::session_from_device` (`M`) | `security/session.routes.ts:436` (deviceHydrateLimiter) | sí · Rust exige `require_session(M)` en vez de hidratar por `device_id`+identity token |
| DELETE | `/api/v1/auth/sessions/current` | `mod.rs:73` `compat_auth::delete_current_session` (token opc.) | `security/session.routes.ts:409` (`reqM`) | sí · Rust no exige sesión válida (`if let Some(tok)`) |
| POST | `/api/v1/auth/sessions/others/close` | `mod.rs:74` `compat_auth::close_other_sessions` (`M`) | `security/session.routes.ts:400` (`reqM`) | no (menor) · Docstore vs tablas SQL |
| POST | `/api/v1/auth/token/refresh` | `mod.rs:75` `compat_auth::refresh_auth_token` (refresh tok) | `security/session.routes.ts:464` (authLimiter) | sí · Rust sin rotación/detección de reuso en tabla SQL |
| POST | `/api/v1/auth/step-up` | `mod.rs:76` `compat_auth::issue_step_up` (`M`) | `security/session.routes.ts:509` (`reqM`, authLimiter) | sí · Rust sin authLimiter dedicado |
| POST | `/api/v1/auth/pin/change` | `mod.rs:77` `compat_auth::change_merchant_pin` (`M`) | `security/session.routes.ts:516` (`reqM`, authLimiter) | sí · Rust sin authLimiter/lockout compartido SQL |
| POST | `/api/v1/auth/pin/recover/otp/start` | `mod.rs:78` `compat_auth::start_otp_pin_recovery` (`pub`) | `security/pinRecovery.routes.ts:275` (`pub`, authLimiter) | sí · B-03/B-04: Rust delega a `send_otp` (502 en prod OK), pero sin `otp_send_log` (60s/5h/10d/global), sin `phone_otps` SQL, sin `usage_counters` |
| POST | `/api/v1/auth/pin/recover/otp/complete` | `mod.rs:79` `compat_auth::complete_otp_pin_recovery` (`pub`) | `security/pinRecovery.routes.ts:349` (`pub`, authLimiter) | sí · Rust NO valida `expires_at`, NO limita intentos, NO consume/borra OTP (reutilizable!) |
| POST | `/api/v1/auth/pin/recover/start` | `mod.rs:80` `compat_auth::start_didit_pin_recovery` (`pub`) | `security/pinRecovery.routes.ts:87` (`pub`, authLimiter) | sí · Rust en `!sandbox` siempre `503 DIDIT_RECOVERY_NOT_CONFIGURED` |
| POST | `/api/v1/auth/pin/recover/complete` | `mod.rs:81` `compat_auth::complete_didit_pin_recovery` (`pub`) | `security/pinRecovery.routes.ts:161` (`pub`, authLimiter) | sí · Rust en `!sandbox` siempre `503 DIDIT_RECOVERY_NOT_CONFIGURED` |
| POST | `/api/v1/auth/integrity/verify` | `mod.rs:82` `compat_auth::verify_integrity` (`NOAUTH!`) | `security/session.routes.ts:639` (`reqM`) | sí · Rust sin `require_session`, STUB que confía en `body.rooted` sin Play Integrity real |
| POST | `/api/v1/auth/biometric/enroll/start` | `mod.rs:83` `compat_auth::biometric_stub_ok` (`NOAUTH!`,`STUB`) | `security/biometric.routes.ts:129` (id/bio, rl) | sí · Rust STUB sin auth |
| POST | `/api/v1/auth/biometric/enroll/complete` | `mod.rs:84` `compat_auth::biometric_stub_ok` (`NOAUTH!`,`STUB`) | `security/biometric.routes.ts:209` (id/bio, rl) | sí · Rust STUB sin auth |
| POST | `/api/v1/auth/biometric/login/challenge` | `mod.rs:85` `compat_auth::biometric_stub_ok` (`NOAUTH!`,`STUB`) | `security/biometric.routes.ts:309` (rl) | sí · Rust STUB sin auth |
| POST | `/api/v1/auth/biometric/login/verify` | `mod.rs:86` `compat_auth::biometric_stub_ok` (`NOAUTH!`,`STUB`) | `security/biometric.routes.ts:362` (rl) | sí · Rust STUB sin auth (acepta cualquier firma!) |
| POST | `/api/v1/auth/biometric/revoke` | `mod.rs:87` `compat_auth::biometric_stub_ok` (`NOAUTH!`,`STUB`) | `security/biometric.routes.ts:296` (id/bio, rl) | sí · Rust STUB sin auth |
| POST | `/api/v1/auth/biometric-key` | `mod.rs:88` `compat_auth::biometric_stub_ok` (`NOAUTH!`,`STUB`) | `security/biometric.routes.ts:38` (`reqM`) | sí · Rust STUB sin auth |
| POST | `/api/v1/auth/biometric-verify` | `mod.rs:90` `compat_auth::biometric_stub_ok` (`NOAUTH!`,`STUB`) | `security/biometric.routes.ts:55` (`reqM`) | sí · Rust STUB sin auth |
| POST | `/api/v1/onboarding/sessions` | `mod.rs:92` `compat_auth::create_onboarding_session` (`pub`) | `onboarding.routes.ts:49` (`pub`) | no (menor) · Docstore vs SQL |
| POST | `/api/v1/onboarding/otp/send` | `mod.rs:93` `compat_auth::send_otp` (`pub`) | `onboarding.routes.ts:96` (`pub`, otpLimiter) | sí · B-03/B-04: ambos dan `502 OTP_DELIVERY_FAILED` en prod sin entrega real; Rust NO usa `otp_send_log` (sin topes 60s/5h/10d/global), NO usa `usage_counters`, OTP solo en RAM (se pierde en restart), sin `otpLimiter` ni `delivery_provider` |
| POST | `/api/v1/onboarding/otp/verify` | `mod.rs:94` `compat_auth::verify_otp` (`pub`) | `onboarding.routes.ts:165` (`pub`, otpLimiter) | sí · Rust sin `expires_at` check, sin límite de 5 intentos (`OTP_LOCKED` 429), sin `phone_otps` SQL; acepta `"123456"` si `sandbox && !is_prod` |
| POST | `/api/v1/onboarding/sessions/{session_id}/merchant-identity` | `mod.rs:95` `compat_auth::save_merchant_identity` (`pub`) | `onboarding.routes.ts:310` (`pub`) | sí · Rust sin validaciones SQL completas de unicidad/RENIEC |
| GET | `/api/v1/onboarding/merchant-kyc/{request_id}` | `mod.rs:96` `compat_auth::get_onboarding_kyc` (`pub`) | `onboarding.routes.ts:453` (`pub`) | sí · Express incluye polling Didit y estado `identity_level` |
| POST | `/api/v1/onboarding/merchant-kyc/{request_id}/verification` | `mod.rs:97` `compat_auth::start_onboarding_verification` (`pub`) | `onboarding.routes.ts:590` (`pub`) | sí · B-04: Rust tiene `didit_per_merchant_daily_cap`/`global_daily_cap` en memoria, no `usage_counters` SQL |
| PUT | `/api/v1/onboarding/sessions/{session_id}/merchant-activity` | `mod.rs:98` `compat_auth::save_merchant_activity` (`pub`) | `onboarding.routes.ts:691` (`pub`) | no (menor) |
| PUT | `/api/v1/onboarding/sessions/{session_id}/merchant-location` | `mod.rs:99` `compat_auth::save_merchant_location` (`pub`) | `onboarding.routes.ts:189` (`pub`) | no (menor) |
| PUT | `/api/v1/onboarding/sessions/{session_id}/products` | `mod.rs:100` `compat_auth::save_onboarding_products` (`pub`) | `onboarding.routes.ts:732` (`pub`) | no (menor) |
| POST | `/api/v1/onboarding/sessions/{session_id}/complete` | `mod.rs:101` `compat_auth::complete_onboarding` (`pub`) | `onboarding.routes.ts:776` (`pub`) | sí · B-04: Rust no persiste `identity_level` ni tablas SQL relacionales |
| POST | `/api/v1/onboarding/sessions/{session_id}/security-pin` | `mod.rs:102` `compat_auth::set_security_pin` (`pub`) | `onboarding.routes.ts:947` (`pub`) | no (menor) |
| GET | `/api/v1/onboarding/kyc-capabilities` | `mod.rs:103` `kyc::kyc_capabilities` (`pub`) | `onboarding.routes.ts:214` (`pub`) | no (menor) |
| GET | `/api/v1/onboarding/reniec/{dni}` | `mod.rs:104` `kyc::lookup_reniec_dni` (`pub`) | `onboarding.routes.ts:240` (`pub`, rl) | sí · Rust sin `reniecLookupLimiter` por ruta ni cache DB compartido Express |
| POST | `/api/v1/onboarding/dni/scan` | `mod.rs:408` `compat_auth::scan_dni_document` (`pub`, 8MB) | `onboarding.routes.ts:283` (`pub`, dniScanLimiter, 7.5MB) | sí · B-04: sin `usage_counters` GEMINI ni `dniScanLimiter` |
| POST | `/api/v1/onboarding/merchant-kyc/{request_id}/documents` | `mod.rs:409` `compat_auth::submit_onboarding_kyc_docs` (`pub`, 8MB) | `onboarding.routes.ts:616` (`pub`, 7.5MB) | sí · B-04: Rust sin `identity_level` SQL ni `KUOTA_FEATURE_FACE_MATCH` gate explícito en handler (revisar `kyc.rs`) |
| GET | `/api/v1/merchants/me/v2/home` | `mod.rs:107` `compat_merchant_v2::get_v2_home` (`M`) | `merchantV2.routes.ts:624` (`M`) | sí · Rust no incluye `identity_level`/estado crédito SQL completo |
| GET | `/api/v1/merchants/me/home` | `mod.rs:108` `compat_merchant_v2::get_v2_home` (`M`) | `merchant.routes.ts:201` (`M`) | sí · Alias de `v2/home` en Rust vs payload v1 distinto en Express |
| GET | `/api/v1/merchants/me/welcome-summary` | `mod.rs:109` `compat_merchant_v2::get_v2_home` (`M`) | `merchant.routes.ts:346` (`M`) | sí · Alias de `v2/home` en Rust |
| GET | `/api/v1/merchants/me/kuotear` | `mod.rs:110` `compat_merchant_v2::get_v2_home` (`M`) | `merchant.routes.ts:295` (`M`) | sí · Alias de `v2/home` en Rust |
| GET | `/api/v1/merchants/me/profile-access` | `mod.rs:111` `compat_merchant_v2::get_profile_access` (`M`) | `merchant.routes.ts:91` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/v2/products` | `mod.rs:112` `compat_merchant_v2::get_v2_products` (`M`) | `merchantV2.routes.ts:722` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/v2/products/{code}/interest` | `mod.rs:113` `compat_merchant_v2::save_product_interest` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:869` (`M`) | sí · Rust STUB sin auth ni persistencia |
| GET | `/api/v1/merchants/me/v2/subscriptions` | `mod.rs:114` `compat_merchant_v2::get_subscriptions` (`M`) | `merchantV2.routes.ts:881` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/v2/subscriptions` | `mod.rs:114` `compat_merchant_v2::activate_subscription` (`M`) | `merchantV2.routes.ts:895` (`M`) | sí · Express intenta cobro recurrente (`billingAndBank`) |
| POST | `/api/v1/merchants/me/v2/subscriptions/{id}/cancel` | `mod.rs:115` `compat_merchant_v2::cancel_subscription` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:999` (`M`) | sí · Rust STUB sin auth ni persistencia |
| GET | `/api/v1/merchants/me/plan` | `mod.rs:116` `compat_merchant_v2::get_plan` (`M`) | `merchant.routes.ts:50` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/plan` | `mod.rs:116` `compat_merchant_v2::set_plan` (`M`) | `merchant.routes.ts:67` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/account-profile` | `mod.rs:117` `compat_merchant_v2::get_account_profile` (`M`) | `merchantV2.routes.ts:1323` (`M`) | no (menor) |
| PUT | `/api/v1/merchants/me/business` | `mod.rs:118` `compat_merchant_v2::update_business` (`M`) | `merchantV2.routes.ts:1150` (`M`) | no (menor) |
| PUT | `/api/v1/merchants/me/avatar` | `mod.rs:119` `compat_merchant_v2::set_avatar` (`M`) | `merchant.routes.ts:847` (`M`, avatarLimiter) | sí · Rust guarda base64 vs mediaStorage+token Express |
| DELETE | `/api/v1/merchants/me/avatar` | `mod.rs:119` `compat_merchant_v2::remove_avatar` (`M`) | `merchant.routes.ts:861` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/formalize` | `mod.rs:120` `compat_merchant_v2::formalize_merchant` (`M`) | `merchantV2.routes.ts:1019` (`M`, rl) | sí · Express verifica ownership RUC y SUNAT real |
| POST | `/api/v1/merchants/me/ruc` | `mod.rs:121` `compat_merchant_v2::formalize_merchant` (`M`) | `merchant.routes.ts:129` (`M`) | sí · Alias de `formalize` en Rust |
| GET | `/api/v1/merchants/me/ruc/lookup/{ruc}` | `mod.rs:122` `compat_auth::kyc_business_lookup` (`NOAUTH!`) | `merchant.routes.ts:113` (`M`) | sí · Rust sin `require_session` |
| POST | `/api/v1/merchants/me/sales/activate` | `mod.rs:123` `compat_merchant_v2::activate_sales_profile` (`NOAUTH!`,`STUB`) | `merchant.routes.ts:155` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/merchants/me/contacts/lookup` | `mod.rs:124` `compat_merchant_v2::lookup_contact` (`NOAUTH!`) | `merchant.routes.ts:789` (`M`, 2 rate limiters) | sí · **PII:** Rust busca teléfonos sin auth ni rate-limit |
| GET | `/api/v1/merchants/me/sales` | `mod.rs:125` `sales::list_sales` (`M`) | `merchant.routes.ts:629` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/sales` | `mod.rs:125` `compat_merchant_v2::create_manual_sale` (`M`) | `merchant.routes.ts:689` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/sales/summary` | `mod.rs:126` `sales::sales_summary` (`M`) | `merchant.routes.ts:557` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/sales/ingest` | `mod.rs:128` `compat_merchant_v2::ingest_sales_batch` (`M`) | `merchantV2.routes.ts:71` (`M`) | sí · Express clasifica+concilia con Agente en Postgres |
| POST | `/api/v1/merchants/me/sales/ocr` | `mod.rs:129` `compat_merchant_v2::create_manual_sale` (`M`) | `merchant.routes.ts:720` (`M`) | sí · Rust mapeado a venta manual (NO hace OCR real!) |
| GET | `/api/v1/merchants/me/sales/export` | `mod.rs:130` `compat_merchant_v2::export_sales_csv` (`M`) | `merchantV2.routes.ts:278` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/sales/insights` | `mod.rs:131` `compat_merchant_v2::get_sales_insights` (`M`) | `dailyCloseAndPush.routes.ts:84` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/sales/{sale_id}` | `mod.rs:132` `compat_merchant_v2::get_sale_detail` (`M`) | `merchantV2.routes.ts:333` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/sales/{sale_id}/void` | `mod.rs:133` `sales::void_sale` (`M`) | `merchantErp.routes.ts:94` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/products` | `mod.rs:134` `compat_merchant_v2::list_merchant_products` (`M`) | `merchant.routes.ts:377` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/products` | `mod.rs:134` `compat_merchant_v2::create_merchant_product` (`M`) | `merchant.routes.ts:387` (`M`) | no (menor) |
| PATCH | `/api/v1/merchants/me/products/{product_id}` | `mod.rs:135` `compat_merchant_v2::update_merchant_product` (`M`) | `merchantV2.routes.ts:367` (`M`) | no (menor) |
| DELETE | `/api/v1/merchants/me/products/{product_id}` | `mod.rs:135` `store::delete_product` (`M`) | `merchantV2.routes.ts:405` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/products/by-barcode/{code}` | `mod.rs:136` `compat_merchant_v2::find_product_by_barcode` (`M`) | `merchantErp.routes.ts:48` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/products/quick-sale` | `mod.rs:137` `compat_merchant_v2::quick_catalog_sale` (`M`) | `merchantErp.routes.ts:55` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/products/bulk-import` | `mod.rs:138` `compat_merchant_v2::bulk_import_products` (`M`) | `merchantErp.routes.ts:65` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/boletas` | `mod.rs:139` `compat_merchant_v2::get_boletas` (`M`) | `merchantV2.routes.ts:417` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/boletas/{id}/pdf` | `mod.rs:140` `compat_merchant_v2::get_boleta_html` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:429` (`M`) | sí · **XSS:** Rust sin auth, HTML plantilla con `{id}` sin escapar! |
| POST | `/api/v1/merchants/me/boletas/{id}/resend` | `mod.rs:141` `compat_merchant_v2::resend_boleta` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:453` (`M`, rl) | sí · Rust STUB sin auth ni envío WhatsApp/OSE |
| GET | `/api/v1/merchants/me/settlements` | `mod.rs:142` `compat_merchant_v2::get_settlements` (`M`) | `merchantV2.routes.ts:570` (`M`) | sí · Rust `destination_account` hardcoded BCP |
| GET | `/api/v1/merchants/me/settlements/export` | `mod.rs:143` `compat_merchant_v2::export_settlements_csv` (`M`) | `merchantV2.routes.ts:540` (`M`) | sí · Rust devuelve CSV cabecera vacía (`count:0`) |
| GET | `/api/v1/merchants/me/kuota-invoices` | `mod.rs:144` `compat_merchant_v2::get_kuota_invoices` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:587` (`M`) | sí · Rust STUB vacío sin auth |
| PUT | `/api/v1/merchants/me/settlement-account` | `mod.rs:145` `compat_merchant_v2::update_settlement_account` (`M`) | `merchantV2.routes.ts:1232` (`M`, rl) | sí · Express verifica titularidad + cooldown pendiente |
| DELETE | `/api/v1/merchants/me/settlement-account/pending` | `mod.rs:146` `compat_merchant_v2::cancel_pending_settlement` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:1314` (`M`) | sí · Rust STUB sin auth |
| GET | `/api/v1/merchants/me/daily-close` | `mod.rs:147` `compat_merchant_v2::get_daily_close` (`M`) | `dailyCloseAndPush.routes.ts:60` (`M`) | sí · Rust `count:0` por canal, `whatsapp_url:"https://wa.me/"` |
| PUT | `/api/v1/merchants/me/daily-close/settings` | `mod.rs:148` `compat_merchant_v2::save_daily_close_settings` (`NOAUTH!`,`STUB`) | `dailyCloseAndPush.routes.ts:67` (`M`) | sí · Rust STUB sin auth ni persistencia |
| POST | `/api/v1/merchants/me/daily-close/send` | `mod.rs:149` `compat_merchant_v2::send_daily_close_now` (`M`) | `dailyCloseAndPush.routes.ts:77` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/goals` | `mod.rs:150` `compat_merchant_v2::get_sales_goals` (`M`) | `merchantErp.routes.ts:21` (`M`) | no (menor) |
| PUT | `/api/v1/merchants/me/goals` | `mod.rs:150` `compat_merchant_v2::save_sales_goals` (`M`) | `merchantErp.routes.ts:26` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/receivables` | `mod.rs:151` `compat_merchant_v2::get_receivables` (`M`) | `fiadoExpenses.routes.ts:18` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/receivables` | `mod.rs:151` `compat_merchant_v2::create_receivable` (`M`) | `fiadoExpenses.routes.ts:25` (`M`) | no (menor) |
| DELETE | `/api/v1/merchants/me/receivables/{id}` | `mod.rs:152` `compat_merchant_v2::delete_receivable` (`M`) | `fiadoExpenses.routes.ts:53` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/receivables/{id}/payments` | `mod.rs:153` `compat_merchant_v2::pay_receivable` (`M`) | `fiadoExpenses.routes.ts:37` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/receivables/{id}/remind` | `mod.rs:154` `compat_merchant_v2::remind_receivable` (`NOAUTH!`,`STUB`) | `fiadoExpenses.routes.ts:47` (`M`) | sí · Rust STUB sin auth (`delivered:false`) |
| GET | `/api/v1/merchants/me/expenses` | `mod.rs:155` `compat_merchant_v2::get_expenses` (`M`) | `fiadoExpenses.routes.ts:59` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/expenses` | `mod.rs:155` `compat_merchant_v2::create_expense` (`M`) | `fiadoExpenses.routes.ts:67` (`M`) | no (menor) |
| DELETE | `/api/v1/merchants/me/expenses/{id}` | `mod.rs:156` `compat_merchant_v2::delete_expense` (`M`) | `fiadoExpenses.routes.ts:81` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/customers` | `mod.rs:157` `compat_merchant_v2::get_customers_crm` (`M`) | `merchantErp.routes.ts:36` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/accounting/monthly` | `mod.rs:158` `compat_merchant_v2::get_monthly_accounting` (`M`) | `merchantErp.routes.ts:42` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/arco-export` | `mod.rs:159` `compat_merchant_v2::get_arco_export` (`M`) | `merchantErp.routes.ts:75` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/cashier-link` | `mod.rs:160` `compat_merchant_v2::get_cashier_link` (`M`) | `dailyCloseAndPush.routes.ts:92` (`M`) | sí · Endpoint público `/caja/:token` NO existe en Rust! |
| POST | `/api/v1/merchants/me/cashier-link` | `mod.rs:160` `compat_merchant_v2::create_cashier_link` (`M`) | `dailyCloseAndPush.routes.ts:101` (`M`) | sí · Link apunta a `/caja/:token` ausente en Rust |
| DELETE | `/api/v1/merchants/me/cashier-link` | `mod.rs:160` `compat_merchant_v2::revoke_cashier_link` (`M`) | `dailyCloseAndPush.routes.ts:111` (`M`) | sí · Sin SSE `cashierRevoked` Express |
| GET | `/api/v1/merchants/me/team` | `mod.rs:161` `compat_merchant_v2::get_team` (`M`) | `merchantV2.routes.ts:1449` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/team` | `mod.rs:161` `compat_merchant_v2::add_team_member` (`M`) | `merchantV2.routes.ts:1463` (`M`) | no (menor) |
| DELETE | `/api/v1/merchants/me/team/{id}` | `mod.rs:162` `compat_merchant_v2::remove_team_member` (`M`) | `merchantV2.routes.ts:1493` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/notifications/inbox` | `mod.rs:163` `compat_merchant_v2::get_notifications_inbox` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:1387` (`M`) | sí · Rust STUB vacío sin auth |
| POST | `/api/v1/merchants/me/notifications/{id}/read` | `mod.rs:164` `compat_merchant_v2::mark_notification_read` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:1404` (`M`) | sí · Rust STUB sin auth |
| GET | `/api/v1/merchants/me/notifications/preferences` | `mod.rs:165` `compat_merchant_v2::get_notification_prefs` (`NOAUTH!`,`STUB`) | `merchant.routes.ts:273` (`M`) | sí · Rust STUB sin auth |
| PUT | `/api/v1/merchants/me/notifications/preferences` | `mod.rs:165` `compat_merchant_v2::save_notification_prefs` (`NOAUTH!`,`STUB`) | `merchant.routes.ts:278` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/merchants/me/notifications/seen` | `mod.rs:166` `compat_merchant_v2::mark_notification_read` (`NOAUTH!`,`STUB`) | `merchant.routes.ts:288` (`M`) | sí · Rust STUB sin auth |
| GET | `/api/v1/merchants/me/payments/limits` | `mod.rs:167` `compat_merchant_v2::get_payment_limits` (`NOAUTH!`,`STUB`) | `security/paymentSecurity.routes.ts:27` (`reqM`) | sí · Rust STUB fijo sin auth |
| PUT | `/api/v1/merchants/me/payments/limits` | `mod.rs:167` `compat_merchant_v2::update_payment_limits` (`NOAUTH!`,`STUB`) | `security/paymentSecurity.routes.ts:33` (`reqM`, optIdemp) | sí · Rust STUB sin auth ni cooldown/persistencia |
| DELETE | `/api/v1/merchants/me/payments/limits/pending` | `mod.rs:168` `compat_merchant_v2::get_payment_limits` (`NOAUTH!`,`STUB`) | `security/paymentSecurity.routes.ts:84` (`reqM`) | sí · Rust reutiliza `get_payment_limits` (no cancela nada!) |
| GET | `/api/v1/merchants/me/payments/devices` | `mod.rs:169` `compat_merchant_v2::get_payment_devices` (`NOAUTH!`,`STUB`) | `security/paymentSecurity.routes.ts:92` (`reqM`) | sí · Rust STUB sin auth |
| DELETE | `/api/v1/merchants/me/payments/devices/{ref_id}` | `mod.rs:170` `compat_merchant_v2::revoke_payment_device` (`NOAUTH!`,`STUB`) | `security/paymentSecurity.routes.ts:112` (`reqM`) | sí · Rust STUB sin auth |
| GET | `/api/v1/merchants/me/payments/alerts` | `mod.rs:171` `compat_merchant_v2::get_payment_alerts` (`NOAUTH!`,`STUB`) | `security/paymentSecurity.routes.ts:130` (`reqM`) | sí · Rust STUB vacío sin auth |
| GET | `/api/v1/merchants/me/listener/telemetry` | `mod.rs:172` `compat_merchant_v2::listener_telemetry` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:1535` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/merchants/me/listener/telemetry` | `mod.rs:172` `compat_merchant_v2::listener_telemetry` (`NOAUTH!`,`STUB`) | `merchantV2.routes.ts:1502` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/merchants/me/devices/push-token` | `mod.rs:173` `compat_merchant_v2::register_push_token` (`NOAUTH!`,`STUB`) | `dailyCloseAndPush.routes.ts:27` (`M`) | sí · Rust STUB sin auth (`fcm_configured:true` hardcoded) |
| GET | `/api/v1/merchants/me/devices/push-status` | `mod.rs:174` `compat_merchant_v2::get_push_status` (`NOAUTH!`,`STUB`) | `dailyCloseAndPush.routes.ts:55` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/merchants/me/kyc/start` | `mod.rs:176` `kyc::start_my_kyc` (`M`) | `merchantV2.routes.ts:1590` (`M`, selfKycLimiter) | sí · B-04: Rust usa cap Didit en memoria (no `usage_counters` SQL) |
| POST | `/api/v1/merchants/me/kyc/documents` | `mod.rs:410` `compat_merchant_v2::submit_self_kyc_docs` (`M`, 8MB) | `merchantV2.routes.ts:1633` (`M`, selfKycLimiter, 7.5MB) | sí · B-04: Express actualiza `identity_level` en Postgres |
| DELETE | `/api/v1/merchants/me/biometric-consent` | `mod.rs:177` `compat_merchant_v2::revoke_biometric_consent` (`M`) | `merchantV2.routes.ts:1442` (`M`, rl) | no (menor) |
| POST | `/api/v1/merchants/me/account/delete` | `mod.rs:178` `compat_merchant_v2::request_account_deletion` (`M` o `B`) | `merchantV2.routes.ts:1417` (`M`, rl) | no (menor) |
| GET | `/api/v1/merchants/me/sync/stream` | `mod.rs:179` `sales::sync_stream` (`M`) | `merchant.routes.ts:440` (`M`) | no (menor) · SSE 10K+ tokio vs EventEmitter/Redis |
| GET | `/api/v1/merchants/me/sync/state` | `mod.rs:180` `sales::sync_state` (`M`) | `merchant.routes.ts:550` (`M`) | no (menor) |
| GET | `/api/v1/merchants/me/billing` | `mod.rs:181` `sales::get_billing` (`M`) | `merchantV2.routes.ts:1164` (`M`) | no (menor) |
| PUT | `/api/v1/merchants/me/billing` | `mod.rs:181` `sales::update_billing` (`M`) | `merchantV2.routes.ts:1179` (`M`) | no (menor) |
| GET | `/api/v1/payment-links` | `mod.rs:184` `payments::list_links` (`M`) | `paymentLink.routes.ts:244` (`reqM`) | no (menor) |
| POST | `/api/v1/payment-links` | `mod.rs:184` `payments::create_link` (`M`, B-01) | `paymentLink.routes.ts:118` (`reqM`, `LINK_CREATE`, idemp, B-01) | sí · B-01 OK (`503 SANDBOX_BLOCKED_IN_PRODUCTION` en ambos); Rust sin `idempotent`, sin límites/antifraude/PIN step-up ni llamada live a 360pay; URL `/pay/link/{id}` vs `/pay/:code` |
| POST | `/api/v1/payment-links/quote` | `mod.rs:185` `compat_v3_pos_agent_buyer::quote_payment_link` (`pub`) | `paymentLink.routes.ts:60` (`pub`) | no (menor) |
| GET | `/api/v1/payment-links/overview` | `mod.rs:186` `compat_v3_pos_agent_buyer::pos_overview` (`M`) | `paymentLink.routes.ts:252` (`reqM`) | no (menor) |
| POST | `/api/v1/payment-links/bulk` | `mod.rs:187` `compat_v3_pos_agent_buyer::create_bulk_links` (`M`) | `paymentLink.routes.ts:329` (`reqM`, `LINK_CREATE`, optIdemp) | sí · B-01: Rust no chequea `sandbox_blocked` en `bulk` ni `idempotent`; URL `/pay/{id}` |
| GET | `/api/v1/payment-links/public/{code}` | `mod.rs:188` `compat_v3_pos_agent_buyer::get_public_link` (`pub`) | `paymentLink.routes.ts:83` (`pub`, rl, `PUBLIC_PAY`) | sí · Express valida MAC de código y firma anti-tamper; Rust lookup directo |
| GET | `/api/v1/payment-links/{link_id}` | `mod.rs:189` `compat_v3_pos_agent_buyer::get_payment_link` (`M`) | `paymentLink.routes.ts:731` (`reqM`) | no (menor) |
| GET | `/api/v1/payment-links/{link_id}/detail` | `mod.rs:190` `compat_v3_pos_agent_buyer::get_payment_link_detail` (`M`) | `paymentLink.routes.ts:451` (`reqM`) | no (menor) |
| POST | `/api/v1/payment-links/{link_id}/issue` | `mod.rs:191` `compat_v3_pos_agent_buyer::issue_payment_link` (`M`) | `paymentLink.routes.ts:752` (`reqM`, B-01) | sí · **B-01:** Rust NO chequea `sandbox_blocked` en `issue`! |
| POST | `/api/v1/payment-links/{link_id}/cancel` | `mod.rs:192` `compat_v3_pos_agent_buyer::cancel_payment_link` (`M`) | `paymentLink.routes.ts:819` (`reqM`) | no (menor) |
| POST | `/api/v1/payment-links/{link_id}/sync-360pay` | `mod.rs:193` `compat_v3_pos_agent_buyer::sync_link_360pay` (`M`) | `paymentLink.routes.ts:791` (`reqM`, rl, B-01) | sí · **B-01:** Rust NO chequea `sandbox_blocked` en `sync-360pay`! |
| PATCH | `/api/v1/payment-links/{link_id}/customer` | `mod.rs:194` `compat_v3_pos_agent_buyer::set_link_customer` (`M`) | `paymentLink.routes.ts:738` (`reqM`) | no (menor) |
| POST | `/api/v1/payment-links/{link_id}/reminders` | `mod.rs:195` `compat_v3_pos_agent_buyer::link_reminders` (`NOAUTH!`,`STUB`) | `paymentLink.routes.ts:500` (`reqM`, reminderLimiter) | sí · Rust STUB sin auth |
| POST | `/api/v1/payment-links/{link_id}/refund` | `mod.rs:196` `compat_v3_pos_agent_buyer::link_refund` (`NOAUTH!`,`STUB`) | `paymentLink.routes.ts:557` (`reqM`, optIdemp) | sí · Rust STUB sin auth (simula `APPROVED` sin tocar dinero/DB) |
| POST | `/api/v1/payment-links/{link_id}/dispute` | `mod.rs:197` `compat_v3_pos_agent_buyer::link_dispute` (`NOAUTH!`,`STUB`) | `paymentLink.routes.ts:659` (`reqM`) | sí · Rust STUB sin auth |
| POST | `/api/v1/sandbox/360pay/pay` | `mod.rs:199` `compat_v3_pos_agent_buyer::sandbox_360pay_link` (`pub`, B-01) | `webhook.routes.ts:80` (`pub`, `PUBLIC_PAY`, B-01) | sí · B-01 OK (`503` en prod); Rust sin firma webhook interna ni `PUBLIC_PAY` |
| POST | `/api/v1/dev/settle-pending` | `mod.rs:200` `compat_v3_pos_agent_buyer::dev_settle_pending` (`NOAUTH!`,`STUB`) | `dev.routes.ts:86` (solo `!isProd`) | sí · **Seguridad:** Rust monta `/api/v1/dev/settle-pending` también en producción (STUB `settled:0`)! |
| GET | `/api/v1/store/me` | `mod.rs:202` `compat_v3_pos_agent_buyer::get_my_store` (`M`) | `store.routes.ts:362` (`M`) | sí · Rust `collections:[]`, `pending_refunds_count:0`, `delivery_methods` fijos |
| PUT | `/api/v1/store/me` | `mod.rs:202` `compat_v3_pos_agent_buyer::save_my_store` (`M`) | `store.routes.ts:443` (`M`) | sí · Rust solo actualiza `business_name` y `store_slug` en memoria (sin `persist_doc`!) |
| POST | `/api/v1/store/me/publish` | `mod.rs:203` `compat_v3_pos_agent_buyer::publish_or_pause_store` (`NOAUTH!`,`STUB`) | `store.routes.ts:694` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/store/me/pause` | `mod.rs:204` `compat_v3_pos_agent_buyer::publish_or_pause_store` (`NOAUTH!`,`STUB`) | `store.routes.ts:708` (`M`) | sí · Rust STUB devuelve `{status:"LIVE",paused:false}` incluso en `/pause`! |
| GET | `/api/v1/store/me/products` | `mod.rs:205` `store::list_my_products` (`M`) | `store.routes.ts:717` (`M`) | no (menor) |
| POST | `/api/v1/store/me/products` | `mod.rs:205` `store::create_product` (`M`) | `store.routes.ts:888` (`M`) | no (menor) |
| PUT | `/api/v1/store/me/products/{product_id}` | `mod.rs:206` `compat_merchant_v2::update_merchant_product` (`M`) | `store.routes.ts:1156` (`M`) | no (menor) |
| DELETE | `/api/v1/store/me/products/{product_id}` | `mod.rs:206` `store::delete_product` (`M`) | `store.routes.ts:1254` (`M`) | no (menor) |
| POST | `/api/v1/store/me/products/{product_id}/suggest-description` | `mod.rs:207` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:1319` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/store/me/products/ai-scan` | `mod.rs:208` `lens::ai_scan_product` (`M`) | `store.routes.ts:954` (`M`, aiScannerLimiter) | sí · B-04: Rust sin `usage_counters` GEMINI ni limiter dedicado |
| POST | `/api/v1/store/me/products/ai-confirm` | `mod.rs:209` `lens::ai_confirm_product` (`M`) | `store.routes.ts:974` (`M`, aiScannerLimiter) | no (menor) |
| GET | `/api/v1/store/me/delivery` | `mod.rs:210` `compat_v3_pos_agent_buyer::store_delivery_methods` (`NOAUTH!`,`STUB`) | `store.routes.ts:1331` (`M`) | sí · Rust STUB sin auth |
| PUT | `/api/v1/store/me/delivery` | `mod.rs:210` `compat_v3_pos_agent_buyer::store_delivery_methods` (`NOAUTH!`,`STUB`) | `store.routes.ts:1337` (`M`) | sí · Rust STUB sin auth ni persistencia |
| PUT | `/api/v1/store/me/agents` | `mod.rs:211` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:1370` (`M`) | sí · Rust STUB sin auth |
| GET | `/api/v1/store/me/orders` | `mod.rs:212` `compat_v3_pos_agent_buyer::get_my_store_orders` (`M`) | `store.routes.ts:1400` (`M`) | sí · Rust sin paginación/filtros/`refunds` |
| POST | `/api/v1/store/me/orders/{order_id}/accept` | `mod.rs:213` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:1591` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/store/me/orders/{order_id}/reject` | `mod.rs:214` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:1598` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/store/me/orders/{order_id}/ship` | `mod.rs:215` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:1606` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/store/me/orders/{order_id}/deliver` | `mod.rs:216` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:1613` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/store/me/orders/{order_id}/fulfill` | `mod.rs:217` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:1621` (`M`) | sí · Rust STUB sin auth |
| GET | `/api/v1/store/me/refunds` | `mod.rs:218` `compat_v3_pos_agent_buyer::buyer_empty_list` (`NOAUTH!`,`STUB`) | `store.routes.ts:1639` (`M`) | sí · Rust STUB vacío sin auth |
| POST | `/api/v1/store/me/orders/{order_id}/refunds/{refund_id}/resolve` | `mod.rs:219` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:1653` (`M`) | sí · Rust STUB sin auth |
| GET | `/api/v1/store/me/mcp-connectors` | `mod.rs:220` `compat_v3_pos_agent_buyer::merchant_mcp_connectors` (`NOAUTH!`,`STUB`) | `store.routes.ts:2024` (`M`) | sí · Rust STUB sin auth; dice `tools_count:7` pero `mcp.rs` expone **3** tools (Express: **28**) |
| POST | `/api/v1/store/me/mcp-connectors` | `mod.rs:220` `compat_v3_pos_agent_buyer::create_mcp_connector` (`NOAUTH!`,`STUB`) | `store.routes.ts:2072` (`M`, rl) | sí · Rust genera token `kbm_` sin auth ni persistencia en DB |
| DELETE | `/api/v1/store/me/mcp-connectors/{id}` | `mod.rs:221` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:2156` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/store/me/mcp-connectors/revoke-all` | `mod.rs:222` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:2122` (`M`, rl) | sí · Rust STUB sin auth |
| POST | `/api/v1/store/me/media` | `mod.rs:223` `compat_v3_pos_agent_buyer::upload_store_media` (`NOAUTH!`,`STUB`) | `store.routes.ts:2011` (`M`) | sí · Rust hace eco del base64 sin auth ni almacenamiento |
| POST | `/api/v1/store/me/search/reindex` | `mod.rs:224` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `store.routes.ts:2004` (`M`) | sí · Rust STUB sin auth |
| GET | `/api/v1/store/public/{slug}` | `mod.rs:226` `store::public_store_json` (`pub`) | `store.routes.ts:1729` (`pub`) | no (menor) |
| GET | `/api/v1/public/orders/{order_id}/pay-info` | `mod.rs:227` `store::public_order_pay_info` (`pub`) | `public.routes.ts:78` (`pub`, alias) | no (menor) |
| POST | `/api/v1/sandbox/360pay/pay-order` | `mod.rs:228` `store::pay_order_sandbox` (`pub`, B-01) | `webhook.routes.ts:171` (`pub`, B-01) | no (menor) · B-01 OK (`503` en prod en ambos) |
| POST | `/api/v1/webhooks/didit` | `mod.rs:230` `kyc::didit_webhook` (HMAC `X-Signature-V2`/`X-Signature`) | `webhook.routes.ts:45` (HMAC Didit, rl) | sí · B-04: Express sincroniza `identity_level` en Postgres; Rust 503 si falta `DIDIT_WEBHOOK_SECRET` |
| GET | `/api/v1/agent/overview` | `mod.rs:235` `compat_v3_pos_agent_buyer::agent_overview` (`M`) | `agent/config.routes.ts:32` (`M`) | no (menor) |
| PUT | `/api/v1/agent/config` | `mod.rs:236` `whatsapp::update_agent_config` (`M`) | `agent/config.routes.ts:284` (`M`) | no (menor) |
| POST | `/api/v1/agent/connect` | `mod.rs:237` `compat_v3_pos_agent_buyer::agent_whatsapp_quick_connect` (`M`) | `agent/config.routes.ts:151` (`M`, rl) | no (menor) |
| PUT | `/api/v1/agent/meta-cloud` | `mod.rs:238` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `agent/config.routes.ts:183` (`M`, rl) | sí · Rust STUB sin auth |
| GET | `/api/v1/agent/whatsapp/status` | `mod.rs:239` `compat_v3_pos_agent_buyer::agent_whatsapp_status` (`M`) | `agentMetaSignup.routes.ts:191` (`M`) | no (menor) |
| POST | `/api/v1/agent/whatsapp/quick-connect` | `mod.rs:240` `compat_v3_pos_agent_buyer::agent_whatsapp_quick_connect` (`M`) | `agentMetaSignup.routes.ts:123` (`M`, rl) | no (menor) |
| POST | `/api/v1/agent/whatsapp/disconnect` | `mod.rs:241` `compat_v3_pos_agent_buyer::agent_whatsapp_disconnect` (`M`) | `agentMetaSignup.routes.ts:217` (`M`, rl) | no (menor) |
| POST | `/api/v1/agent/whatsapp/test` | `mod.rs:242` `compat_v3_pos_agent_buyer::agent_whatsapp_test` (`NOAUTH!`,`STUB`) | `agentMetaSignup.routes.ts:241` (`M`, rl) | sí · Rust STUB sin auth ni envío real (`message_id:null`) |
| GET | `/api/v1/agent/meta/embedded-signup/config` | `mod.rs:243` `compat_v3_pos_agent_buyer::agent_meta_signup_config` (`NOAUTH!`,`STUB`) | `agentMetaSignup.routes.ts:303` (`M`) | sí · Rust siempre `configured:false`, sin auth |
| POST | `/api/v1/agent/meta/embedded-signup/exchange` | `mod.rs:244` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `agentMetaSignup.routes.ts:434` (`M`, rl) | sí · Rust STUB sin auth |
| POST | `/api/v1/agent/brain/test` | `mod.rs:245` `compat_v3_pos_agent_buyer::agent_brain_test` (`M`) | `agent/config.routes.ts:437` (`M`, rl) | sí · Rust local/Gemini sin `usage_counters` |
| GET | `/api/v1/agent/conversations` | `mod.rs:246` `whatsapp::list_conversations` (`M`) | `agent/conversations.routes.ts:20` (`M`) | no (menor) |
| GET | `/api/v1/agent/conversations/{id}` | `mod.rs:247` `compat_v3_pos_agent_buyer::agent_conversation_detail` (`NOAUTH!`) | `agent/conversations.routes.ts:35` (`M`) | sí · **IDOR/PII:** Rust devuelve `agent_conversations` globales sin auth ni filtro `merchant_id` |
| POST | `/api/v1/agent/conversations/{id}/takeover` | `mod.rs:248` `compat_v3_pos_agent_buyer::agent_takeover_or_msg` (`NOAUTH!`,`STUB`) | `agent/conversations.routes.ts:63` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/agent/conversations/{id}/messages` | `mod.rs:249` `compat_v3_pos_agent_buyer::agent_takeover_or_msg` (`NOAUTH!`,`STUB`) | `agent/conversations.routes.ts:74` (`M`, rl) | sí · Rust STUB sin auth ni envío Meta Cloud |
| GET | `/api/v1/agent/payments` | `mod.rs:250` `compat_v3_pos_agent_buyer::agent_payments` (`NOAUTH!`,`STUB`) | `agent/conversations.routes.ts:134` (`M`) | sí · Rust STUB vacío sin auth |
| POST | `/api/v1/agent/payments/{id}/cancel` | `mod.rs:251` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `agent/conversations.routes.ts:149` (`M`) | sí · Rust STUB sin auth |
| POST | `/api/v1/agent/charge` | `mod.rs:252` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `agent/conversations.routes.ts:169` (`M`, rl) | sí · Rust STUB sin auth |
| GET | `/api/v1/merchants/me/reconciliation/overview` | `mod.rs:255` `reconciliation::get_overview` (`M`) | `reconciliation.routes.ts:24` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/reconciliation/vouchers` | `mod.rs:256` `reconciliation::ingest_voucher` (`M`) | `reconciliation.routes.ts:81` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/reconciliation/vouchers/scan` | `mod.rs:257` `reconciliation::ingest_voucher` (`M`) | `reconciliation.routes.ts:121` (`M`) | sí · B-04: Express usa OCR Vision Gemini con `usage_counters` |
| POST | `/api/v1/merchants/me/reconciliation/statements/import` | `mod.rs:258` `reconciliation::import_bank_csv` (`M`) | `reconciliation.routes.ts:30` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/reconciliation/run` | `mod.rs:259` `reconciliation::run_reconciliation` (`M`) | `reconciliation.routes.ts:182` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/reconciliation/vouchers/{voucher_id}/approve` | `mod.rs:260` `reconciliation::approve_voucher` (`M`) | `reconciliation.routes.ts:188` (`M`) | no (menor) |
| POST | `/api/v1/merchants/me/reconciliation/vouchers/{voucher_id}/reject` | `mod.rs:261` `reconciliation::reject_voucher` (`M`) | `reconciliation.routes.ts:196` (`M`) | no (menor) |
| POST | `/api/v1/buyer/register` | `mod.rs:263` `compat_v3_pos_agent_buyer::register_buyer` (`pub`) | `buyer.routes.ts:205` (`pub`, buyerLimiter) | no (menor) |
| POST | `/api/v1/buyer/activate-from-merchant` | `mod.rs:264` `compat_v3_pos_agent_buyer::activate_buyer_from_merchant` (`M`) | `buyer.routes.ts:335` (`pub`/buyerLimiter) | sí · Rust exige `require_session(M)` |
| GET | `/api/v1/buyer/me` | `mod.rs:265` `buyer::get_profile` (`B`) | `buyer.routes.ts:484` (`B`) | no (menor) |
| GET | `/api/v1/buyer/budget` | `mod.rs:267` `compat_v3_pos_agent_buyer::get_buyer_budget` (`B`) | `buyer.routes.ts:1052` (`B`) | no (menor) |
| PUT | `/api/v1/buyer/budget` | `mod.rs:267` `compat_v3_pos_agent_buyer::update_buyer_budget` (`B`) | `buyer.routes.ts:1059` (`B`, buyerLimiter) | no (menor) |
| PUT | `/api/v1/buyer/preferences` | `mod.rs:268` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:929` (`B`) | sí · Rust STUB sin auth |
| PUT | `/api/v1/buyer/profile` | `mod.rs:269` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:947` (`B`) | sí · Rust STUB sin auth |
| PUT | `/api/v1/buyer/avatar` | `mod.rs:270` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1790` (`B`, rl) | sí · Rust STUB sin auth |
| DELETE | `/api/v1/buyer/avatar` | `mod.rs:270` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1807` (`B`) | sí · Rust STUB sin auth |
| POST | `/api/v1/buyer/logout` | `mod.rs:271` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1016` (`B`) | sí · Rust NO revoca sesión |
| POST | `/api/v1/buyer/account/delete` | `mod.rs:272` `compat_merchant_v2::request_account_deletion` (`M` o `B`) | `buyer.routes.ts:1024` (`B`) | no (menor) |
| POST | `/api/v1/buyer/pin/change` | `mod.rs:273` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:962` (`B`, buyerLimiter) | sí · Rust STUB sin auth (no cambia PIN!) |
| GET | `/api/v1/buyer/devices` | `mod.rs:274` `compat_v3_pos_agent_buyer::buyer_empty_list` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:997` (`B`) | sí · Rust STUB vacío sin auth |
| POST | `/api/v1/buyer/devices/{id}/revoke` | `mod.rs:275` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1006` (`B`) | sí · Rust STUB sin auth |
| GET | `/api/v1/buyer/network/stores` | `mod.rs:276` `compat_v3_pos_agent_buyer::buyer_network_stores_v3` (`pub`) | `buyer.routes.ts:1114` (`B`) | sí · Rust público sin `require_session(B)` |
| GET | `/api/v1/buyer/network/stores/{slug}` | `mod.rs:277` `compat_v3_pos_agent_buyer::get_buyer_network_store_detail` (`pub`) | `buyer.routes.ts:1237` (`B`) | sí · Rust público sin `require_session(B)` |
| GET | `/api/v1/buyer/agent/messages` | `mod.rs:278` `compat_v3_pos_agent_buyer::get_buyer_agent_messages` (`B`) | `buyer.routes.ts:1331` (`B`) | no (menor) |
| POST | `/api/v1/buyer/agent/messages` | `mod.rs:278` `compat_v3_pos_agent_buyer::send_buyer_agent_message` (`B`) | `buyer.routes.ts:1353` (`B`, walletLimiter, gate límites) | sí · Express exige `requireBuyerLimitsConfigured` |
| POST | `/api/v1/buyer/agent/voice` | `mod.rs:279` `compat_v3_pos_agent_buyer::send_buyer_agent_voice` (`B`) | `buyer.routes.ts:1387` (`B`, walletLimiter, gate límites) | sí · Express exige `requireBuyerLimitsConfigured` |
| POST | `/api/v1/buyer/proposals/{proposal_id}/choose` | `mod.rs:280` `compat_v3_pos_agent_buyer::choose_buyer_proposal` (`B`) | `buyer.routes.ts:1426` (`B`, walletLimiter) | no (menor) |
| GET | `/api/v1/buyer/orders` | `mod.rs:281` `buyer::list_orders` (`B`) | `buyer.routes.ts:1603` (`B`) | no (menor) |
| POST | `/api/v1/buyer/orders/direct` | `mod.rs:282` `buyer::create_order` (`B`) | `buyer.routes.ts:1513` (`B`, walletLimiter, gate límites) | sí · Express exige límites configurados + idempotencia |
| POST | `/api/v1/buyer/orders/{id}/confirm-delivery` | `mod.rs:283` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1647` (`B`) | sí · Rust STUB sin auth |
| POST | `/api/v1/buyer/orders/{id}/cancel` | `mod.rs:284` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1655` (`B`) | sí · Rust STUB sin auth |
| POST | `/api/v1/buyer/orders/{id}/rate` | `mod.rs:285` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1664` (`B`) | sí · Rust STUB sin auth |
| POST | `/api/v1/buyer/orders/{id}/refunds` | `mod.rs:286` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1712` (`B`) | sí · Rust STUB sin auth |
| DELETE | `/api/v1/buyer/learned-preferences` | `mod.rs:287` `compat_v3_pos_agent_buyer::buyer_empty_list` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1778` (`B`) | sí · Rust STUB sin auth; falta `GET` |
| DELETE | `/api/v1/buyer/learned-preferences/{id}` | `mod.rs:288` `compat_v3_pos_agent_buyer::buyer_empty_list` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1767` (`B`) | sí · Rust STUB sin auth |
| GET | `/api/v1/buyer/mcp-connectors` | `mod.rs:289` `compat_v3_pos_agent_buyer::buyer_mcp_connectors` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1815` (`B`) | sí · Rust STUB sin auth |
| POST | `/api/v1/buyer/mcp-connectors` | `mod.rs:289` `compat_v3_pos_agent_buyer::create_mcp_connector` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1852` (`B`, walletLimiter) | sí · Rust STUB sin auth ni DB |
| DELETE | `/api/v1/buyer/mcp-connectors/{id}` | `mod.rs:290` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1902` (`B`) | sí · Rust STUB sin auth |
| GET | `/api/v1/buyer/mandates` | `mod.rs:291` `compat_v3_pos_agent_buyer::buyer_mandates` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1925` (`B`) | sí · Rust STUB vacío sin auth |
| POST | `/api/v1/buyer/mandates` | `mod.rs:291` `compat_v3_pos_agent_buyer::create_buyer_mandate` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:1955` (`B`, walletLimiter) | sí · Rust STUB sin auth ni firma AP2 real |
| POST | `/api/v1/buyer/mandates/{id}/revoke` | `mod.rs:292` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:2001` (`B`) | sí · Rust STUB sin auth |
| GET | `/api/v1/buyer/wallet/txns` | `mod.rs:293` `compat_v3_pos_agent_buyer::buyer_empty_list` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:552` (`B`) | sí · Rust STUB vacío sin auth |
| GET | `/api/v1/buyer/agent/orders` | `mod.rs:294` `compat_v3_pos_agent_buyer::buyer_empty_list` (`NOAUTH!`,`STUB`) | `buyer.routes.ts:597` (`B`) | sí · Rust STUB vacío sin auth |
| GET | `/api/v1/merchants/me/phase4/summary` | `mod.rs:296` `compat_v3_pos_agent_buyer::phase4_summary` (`M`) | `phase4.routes.ts:750` (`M`) | sí · Rust retorna cashback/bnpl/credit fijos (`1_250`,`150_000`,`300_000`) |
| GET | `/api/v1/merchants/me/cashback` | `mod.rs:297` `compat_v3_pos_agent_buyer::get_cashback` (`NOAUTH!`,`STUB`) | `phase4.routes.ts:193` (`M`) | sí · Rust STUB fijo sin auth |
| POST | `/api/v1/merchants/me/cashback/withdraw` | `mod.rs:298` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`) | `phase4.routes.ts:221` (`M`, rl) | sí · Rust STUB sin auth |
| GET | `/api/v1/merchants/me/network/suppliers` | `mod.rs:299` `compat_v3_pos_agent_buyer::get_network_suppliers` (`NOAUTH!`,`STUB`) | `phase4.routes.ts:303` (`M`) | sí · Rust STUB 1 proveedor hardcoded sin auth |
| GET | `/api/v1/merchants/me/network/my-supplier` | `mod.rs:300` `compat_v3_pos_agent_buyer::get_my_supplier` (`NOAUTH!`,`STUB`) | `phase4.routes.ts:346` (`M`) | sí · Rust STUB sin auth |
| PUT | `/api/v1/merchants/me/network/my-supplier` | `mod.rs:300` `compat_v3_pos_agent_buyer::get_my_supplier` (`NOAUTH!`,`STUB`) | `phase4.routes.ts:381` (`M`, rl) | sí · Rust STUB sin auth ni persistencia |
| POST | `/api/v1/mcp` | `mod.rs:302` `mcp::handle_mcp_rpc` (`pub`) | `agentProtocol.routes.ts:2115` (`pub`, rl, alias) | sí · Rust **3 tools** (`2025-03-26`, sin OAuth/GET/DELETE) vs Express **28 tools** (`2025-06-18`, Streamable HTTP + OAuth 2.1) |
| GET | `/api/v1/merchants/me/bnpl` | `mod.rs:320` `compat_v3_pos_agent_buyer::get_bnpl` (`NOAUTH!`,`STUB`,`f:credit`) | `phase4.routes.ts:458` (`M`,`f:credit`) | sí · Rust STUB sin auth |
| POST | `/api/v1/merchants/me/bnpl/orders` | `mod.rs:321` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`,`f:credit`) | `phase4.routes.ts:471` (`M`,`f:credit`) | sí · Rust STUB sin auth |
| POST | `/api/v1/merchants/me/bnpl/orders/{id}/pay` | `mod.rs:322` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`,`f:credit`) | `phase4.routes.ts:660` (`M`,`f:credit`) | sí · Rust STUB sin auth |
| POST | `/api/v1/merchants/me/bnpl/orders/{id}/convert` | `mod.rs:323` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`,`f:credit`) | `phase4.routes.ts:716` (`M`,`f:credit`) | sí · Rust STUB sin auth |
| GET | `/api/v1/credit/line` | `mod.rs:324` `compat_v3_pos_agent_buyer::get_credit_line` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:77` (`M`,`f:credit`, `identity_level>=2`) | sí · **B-04:** Rust STUB sin auth ni gate `IDENTITY_LEVEL_2_REQUIRED` |
| GET | `/api/v1/credit/levels` | `mod.rs:325` `compat_v3_pos_agent_buyer::get_credit_levels` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:130` (`f:credit`) | sí · Rust STUB fijo |
| GET | `/api/v1/credit/score/me` | `mod.rs:326` `compat_v3_pos_agent_buyer::get_credit_score` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:635` (`M`,`f:credit`) | sí · Rust STUB `710` sin auth |
| POST | `/api/v1/credit/scoring/signals` | `mod.rs:327` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:643` (`M`,`f:credit`) | sí · Rust STUB sin auth |
| GET | `/api/v1/credit/purchases/active` | `mod.rs:328` `compat_v3_pos_agent_buyer::get_active_credit_purchase` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:439` (`M`,`f:credit`) | sí · Rust STUB `null` sin auth |
| POST | `/api/v1/credit/simulations` | `mod.rs:329` `compat_v3_pos_agent_buyer::simulate_credit` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:136` (`f:credit`) | sí · Rust fórmula plana `tea_pct:28` vs Express |
| POST | `/api/v1/credit/purchases` | `mod.rs:330` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:189` (`M`,`f:credit`, `identity_level>=2`) | sí · **B-04:** Rust STUB sin auth ni gate `IDENTITY_LEVEL_2_REQUIRED` |
| POST | `/api/v1/credit/installments/{id}/pay` | `mod.rs:331` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:499` (`M`,`f:credit`) | sí · Rust STUB sin auth |
| POST | `/api/v1/credit/purchases/{id}/settle` | `mod.rs:332` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`,`f:credit`) | `credit.routes.ts:572` (`M`,`f:credit`) | sí · Rust STUB sin auth |
| POST | `/api/v1/sandbox/openpay/pay` | `mod.rs:341` `compat_v3_pos_agent_buyer::buyer_simple_ok` (`NOAUTH!`,`STUB`,`f:openpay`) | `webhook.routes.ts:331` (`pub`,`f:openpay`, B-01) | sí · **B-01:** Rust STUB sin `sandbox_blocked` ni `!is_prod` cuando `f:openpay=1` |
| POST | `/mcp` | `mod.rs:422` `mcp::handle_mcp_rpc` (`pub`) | `agentProtocol.routes.ts:2115` (`pub`, rl) | sí · Rust 3 tools sin OAuth/GET/DELETE vs Express 28 tools + OAuth 2.1 |
| GET | `/.well-known/ucp` | `mod.rs:423` `mcp::ucp_manifest` (`pub`) | `agentProtocol.routes.ts:1531` (`pub`) | sí · Manifiesto reducido en Rust (sin endpoints `/api/v1/ucp/*`) |
| GET | `/.well-known/assetlinks.json` | `mod.rs:424` `health::android_assetlinks` (`pub`) | `app.ts:404` (`pub`) | no |
| GET | `/kyc/callback` | `mod.rs:425` `health::kyc_callback_ssr` (`pub`, HTML) | `app.ts:421` (`pub`, HTML) | no (menor) |
| GET | `/legal/privacidad` | `mod.rs:426` `landing::ssr_privacidad` (`pub`, HTML) | `legal.routes.ts:281` (`pub`, HTML) | no (menor) · HTML distinto |
| GET | `/legal/terminos` | `mod.rs:427` `landing::ssr_terminos` (`pub`, HTML) | `legal.routes.ts:363` (`pub`, HTML) | no (menor) · HTML distinto |
| GET | `/t/{slug}` | `mod.rs:439` `store::ssr_storefront_page` (`pub`, HTML) | `storePage.routes.ts:157` (`pub`, HTML) | sí · Rust sin `/t/assets/*`, `theme.css`, `og.svg`, `manifest.webmanifest`, ni alias `/tienda/:slug` |
| GET | `/pay/order/{order_id}` | `mod.rs:440` `store::ssr_pay_order_page` (`pub`, HTML) | `payPage.routes.ts:674` (`pub`, HTML, B-01) | sí · **B-01:** Rust SSR NO chequea `sandbox_blocked` (Express devuelve 503 HTML en `payPage.routes.ts:675`) |

**Wildcards `feature_off` en Rust (11 entradas adicionales en `mod.rs`, activas solo con flag en `0`, responden `503 FEATURE_OFF`):**
`ANY /api/v1/credit/{*rest}` (`mod.rs:335`), `ANY /api/v1/merchants/me/bnpl` (`mod.rs:336`), `ANY /api/v1/merchants/me/bnpl/{*rest}` (`mod.rs:337`), `ANY /api/v1/sandbox/openpay/pay` (`mod.rs:344`), `ANY /api/v1/webhooks/openpay` (`mod.rs:345` — ojo: NO existe handler cuando `f.openpay=1`!), `ANY /api/v1/office/{*rest}` (`mod.rs:361`), `ANY /api/v1/cx/{*rest}` (`mod.rs:374`), `ANY /api/v1/archify/{*rest}` (`mod.rs:384`), `ANY /api/v1/openwa/{*rest}` (`mod.rs:389`), `ANY /api/v1/agent/openwa/{*rest}` (`mod.rs:390`), `ANY /api/v1/tiktok/{*rest}` (`mod.rs:396`).

## 2. Tabla cruzada completa (cont.) — Sección B: Exclusivas de Rust (61)

| Método | Ruta completa | Rust (`archivo:línea` / guard) | Express (`archivo:línea` / auth) | Divergente (sí/no + detalle) |
|---|---|---|---|---|
| GET | `/api/v1/public/audit/verify` | `mod.rs:55` `health::verify_audit` (`pub`) | — | sí · Rust-only (en Express está en `GET /api/v1/internal/audit/verify` con `Adm`) |
| POST | `/api/v1/auth/register` | `mod.rs:67` `auth::register` (`pub`) | — | sí · Rust-only (auth dual simplificado) |
| POST | `/api/v1/auth/login` | `mod.rs:68` `auth::login` (`pub`) | — | sí · Rust-only (en Express: `POST /auth/sessions` y `POST /buyer/login`) |
| POST | `/api/v1/auth/logout` | `mod.rs:70` `auth::logout` (token opc.) | — | sí · Rust-only (en Express: `DELETE /auth/sessions/current` y `POST /buyer/logout`) |
| POST | `/api/v1/auth/biometric-challenge` | `mod.rs:89` `compat_auth::biometric_stub_ok` (`NOAUTH!`,`STUB`) | — (usa `GET`) | sí · Método distinto (`POST` en Rust vs `GET` en Express `biometric.routes.ts:42`) |
| GET | `/api/v1/onboarding/sunat/{ruc}` | `mod.rs:105` `kyc::lookup_sunat_ruc` (`pub`) | — | sí · Rust-only (Express usa `/kyc/business-lookup/:ruc` y `/kyc/ruc/:ruc`) |
| POST | `/api/v1/merchants/me/sales/ingest-notification` | `mod.rs:127` `sales::ingest_notification` (`M`) | — | sí · Rust-only (Express usa `/merchants/me/sales/ingest` en lote) |
| GET | `/api/v1/merchants/me/kyc` | `mod.rs:175` `kyc::get_my_kyc` (`M`) | — | sí · Rust-only (en Express solo existe `POST /merchants/me/kyc/start` y `/documents`) |
| GET | `/api/v1/pricing/compute` | `mod.rs:183` `payments::compute_pricing` (`pub`) | — | sí · Rust-only (en Express: `POST /api/v1/payment-links/quote`) |
| POST | `/api/v1/payment-links/{link_id}/pay-sandbox` | `mod.rs:198` `payments::pay_link_sandbox` (`M`, B-01) | — | sí · Rust-only (B-01 OK `503` en prod; en Express: `POST /sandbox/360pay/pay`) |
| GET | `/api/v1/lens/gtin/{code}` | `mod.rs:225` `lens::lookup_gtin` (`pub`) | — | sí · Rust-only (consulta GTIN/GS1) |
| GET | `/api/v1/webhooks/whatsapp` | `mod.rs:231` `whatsapp::verify_whatsapp_webhook` (`pub`, verify token) | — (usa `/agent/webhook/whatsapp`) | sí · Path distinto vs Express `GET /api/v1/agent/webhook/whatsapp` |
| POST | `/api/v1/webhooks/whatsapp` | `mod.rs:231` `whatsapp::ingest_whatsapp_webhook` (HMAC `X-Hub-Signature-256`) | — (usa `/agent/webhook/whatsapp`) | sí · Path distinto vs Express `POST /api/v1/agent/webhook/whatsapp` |
| GET | `/api/v1/agent/config` | `mod.rs:236` `whatsapp::get_agent_config` (`M`) | — (solo `PUT`) | sí · Rust-only |
| POST | `/api/v1/agent/simulate-inbound` | `mod.rs:253` `whatsapp::simulate_inbound` (`M`) | — (usa `/agent/webhook/whatsapp/simulate`) | sí · Path distinto vs Express |
| PUT | `/api/v1/buyer/me/limits` | `mod.rs:266` `buyer::update_limits` (`B`) | — (usa `/buyer/budget`) | sí · Rust-only |
| POST | `/api/v1/buyer/orders` | `mod.rs:281` `buyer::create_order` (`B`) | — (solo `GET`, usa `POST /buyer/orders/direct`) | sí · Rust-only (en Express solo `POST /buyer/orders/direct`) |
| GET | `/api/v1/public/complaints` | `mod.rs:304` `landing::list_complaints` (`NOAUTH!`) | — | sí · **PII:** Rust lista reclamaciones públicamente sin `require_admin`! (Express en `GET /internal/complaints` con `Adm`) |
| POST | `/api/v1/public/complaints` | `mod.rs:304` `landing::create_complaint` (`pub`) | — (usa `/api/v1/complaints`) | sí · Path distinto vs Express `POST /api/v1/complaints` |
| GET | `/api/v1/studio/overview` | `mod.rs:305` `studio::get_overview` (`NOAUTH!`) | — | sí · Rust-only (portal `kuota-studio`, sin auth; lee `mer_gamarra_01`) |
| PUT | `/api/v1/studio/theme` | `mod.rs:306` `studio::update_theme` (`NOAUTH!`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/studio/orders/{order_id}/status` | `mod.rs:307` `studio::update_order_status` (`NOAUTH!`) | — | sí · Rust-only (sin auth!) |
| GET | `/api/v1/growth/overview` | `mod.rs:308` `growth::get_overview` (`NOAUTH!`) | — | sí · Rust-only (portal `kuota-growth`, sin auth!) |
| POST | `/api/v1/growth/campaigns` | `mod.rs:309` `growth::create_campaign` (`NOAUTH!`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/growth/campaigns/{campaign_id}/redeem` | `mod.rs:310` `growth::redeem_campaign` (`NOAUTH!`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/growth/leads` | `mod.rs:311` `growth::create_lead` (`NOAUTH!`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/growth/leads/{lead_id}/stage` | `mod.rs:312` `growth::update_lead_stage` (`NOAUTH!`) | — | sí · Rust-only (sin auth!) |
| GET | `/api/v1/contenido/posts` | `mod.rs:313` `contenido::list_posts` (`NOAUTH!`) | — | sí · Rust-only (portal `kuota-contenido`, sin auth!) |
| POST | `/api/v1/contenido/posts` | `mod.rs:313` `contenido::create_post` (`NOAUTH!`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/contenido/posts/{post_id}/status` | `mod.rs:314` `contenido::update_post_status` (`NOAUTH!`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/contenido/generate` | `mod.rs:315` `contenido::generate_copy` (`NOAUTH!`) | — | sí · Rust-only (sin auth; consume Gemini si key presente, sin `usage_counters`) |
| GET | `/api/v1/office/overview` | `mod.rs:350` `office::get_overview` (`NOAUTH!`,`f:office`) | — | sí · Rust-only (`kuota-office`, **sin `require_admin`!**) |
| GET | `/api/v1/office/golive-readiness` | `mod.rs:351` `office::get_golive_readiness` (`NOAUTH!`,`f:office`) | — (usa `/internal/golive-readiness`) | sí · **Sin `require_admin`!** (Express sí `Adm`) |
| GET | `/api/v1/office/merchants` | `mod.rs:352` `office::list_merchants` (`NOAUTH!`,`f:office`) | — | sí · **PII/Sin `require_admin`!** Expone teléfonos, RUC, KYC |
| POST | `/api/v1/office/merchants/{merchant_id}/plan` | `mod.rs:353` `office::update_merchant_plan` (`Adm`,`f:office`) | — | sí · Rust-only |
| POST | `/api/v1/office/merchants/{merchant_id}/kyc-approve` | `mod.rs:354` `office::approve_merchant_kyc` (`Adm`,`f:office`) | — | sí · Rust-only (sin `identity_level` SQL) |
| POST | `/api/v1/office/merchants/{merchant_id}/kyc-review` | `mod.rs:355` `office::review_merchant_kyc` (`Adm`,`f:office`) | — (usa `/internal/kyc/:id/review`) | sí · Path distinto; sin `identity_level` SQL |
| GET | `/api/v1/office/kyc/face-metrics` | `mod.rs:356` `office::get_kyc_face_metrics` (`Adm`,`f:office`) | — (usa `/internal/kyc/face-metrics`) | sí · Path distinto; flag `office` vs `FACE_MATCH` en Express |
| POST | `/api/v1/office/complaints/{sheet_number}/resolve` | `mod.rs:357` `office::resolve_complaint` (`NOAUTH!`,`f:office`) | — (usa `/internal/complaints/:code/respond`) | sí · **Sin `require_admin`!** |
| POST | `/api/v1/office/leads` | `mod.rs:358` `office::create_lead` (`NOAUTH!`,`f:office`) | — | sí · **Sin `require_admin`!** (re-export `growth::create_lead`) |
| POST | `/api/v1/office/leads/{lead_id}/stage` | `mod.rs:359` `office::update_lead_stage` (`NOAUTH!`,`f:office`) | — | sí · **Sin `require_admin`!** (re-export `growth::update_lead_stage`) |
| GET | `/api/v1/cx/overview` | `mod.rs:366` `cx::get_overview` (`NOAUTH!`,`f:cx_voice`) | — | sí · Rust-only (`kuota-cx`, sin auth!) |
| POST | `/api/v1/cx/calls` | `mod.rs:367` `cx::create_call` (`NOAUTH!`,`f:cx_voice`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/cx/calls/{call_id}/resolve` | `mod.rs:368` `cx::resolve_call` (`NOAUTH!`,`f:cx_voice`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/cx/voice/turn` | `mod.rs:369` `cx::process_voice_turn` (`NOAUTH!`,`f:cx_voice`) | — | sí · Rust-only (reemplaza `calling/voice-agent/agent.py`, sin auth!) |
| POST | `/api/v1/cx/livekit/token` | `mod.rs:370` `cx::mint_livekit_token` (`NOAUTH!`,`f:cx_voice`) | — | sí · **Crítico si `f:cx_voice=1`:** firma JWT LiveKit sin auth! |
| POST | `/api/v1/cx/livekit/webhook` | `mod.rs:371` `cx::ingest_livekit_or_sip_webhook` (`NOAUTH!`,`f:cx_voice`) | — | sí · Sin verificación firma LiveKit! |
| POST | `/api/v1/cx/sip/event` | `mod.rs:372` `cx::ingest_livekit_or_sip_webhook` (`NOAUTH!`,`f:cx_voice`) | — | sí · Sin verificación firma/token SIP! |
| GET | `/api/v1/archify/audits` | `mod.rs:379` `archify::list_audits` (`NOAUTH!`,`f:archify`) | — | sí · Rust-only (`kuota-arch`, sin auth!) |
| POST | `/api/v1/archify/audits/run` | `mod.rs:380` `archify::run_audit` (`NOAUTH!`,`f:archify`) | — | sí · Rust-only (sin auth!) |
| GET | `/api/v1/archify/audits/{audit_id}/export` | `mod.rs:381` `archify::export_audit_markdown` (`NOAUTH!`,`f:archify`) | — | sí · Rust-only (sin auth!) |
| POST | `/api/v1/archify/scan-url` | `mod.rs:382` `archify::scan_live_url` (`NOAUTH!`,`f:archify`) | — | sí · Rust-only (escaneo HTTPS saliente sin auth; valida anti-SSRF) |
| GET | `/landing` | `mod.rs:428` `landing::ssr_landing_home` (`pub`, HTML) | — | sí · Rust-only SSR |
| GET | `/landing/payments` | `mod.rs:429` `landing::ssr_landing_payments` (`pub`, HTML) | — | sí · Rust-only SSR |
| GET | `/landing/rocki` | `mod.rs:430` `landing::ssr_landing_rocki` (`pub`, HTML) | — | sí · Rust-only SSR |
| GET | `/landing/agentic` | `mod.rs:431` `landing::ssr_landing_agentic` (`pub`, HTML) | — (usa `/agentic`) | sí · Path distinto vs Express |
| GET | `/landing/comprar-con-ia` | `mod.rs:432` `landing::ssr_landing_comprar` (`pub`, HTML) | — | sí · Rust-only SSR |
| GET | `/landing/libro-de-reclamaciones` | `mod.rs:433` `landing::ssr_libro_reclamaciones` (`pub`, HTML) | — (usa `/legal/libro-de-reclamaciones`) | sí · Path distinto vs Express |
| POST | `/landing/libro-de-reclamaciones` | `mod.rs:433` `landing::ssr_submit_libro_reclamaciones` (`pub`, HTML) | — (usa `POST /api/v1/complaints`) | sí · Rust-only SSR form submit |
| GET | `/landing/privacidad` | `mod.rs:437` `landing::ssr_privacidad` (`pub`, HTML) | — (usa `/legal/privacidad`) | sí · Alias Rust-only |
| GET | `/landing/terminos` | `mod.rs:438` `landing::ssr_terminos` (`pub`, HTML) | — (usa `/legal/terminos`) | sí · Alias Rust-only |

---

## 2. Tabla cruzada completa (cont.) — Sección C: Exclusivas de Express (185)

| Método | Ruta completa | Rust | Express (`archivo:línea` / auth) | Divergente (sí/no + detalle) |
|---|---|---|---|---|
| GET | `/api/v1/features` | — | `public.routes.ts:16` (`pub`) | sí · Alias ausente en Rust (tiene `/api/v1/public/features`) |
| GET | `/api/v1/stats` | — | `public.routes.ts:21` (`pub`) | sí · Alias ausente en Rust |
| GET | `/api/v1/business-categories` | — | `public.routes.ts:173` (`pub`) | sí · Alias ausente en Rust |
| GET | `/api/v1/seniority-ranges` | — | `public.routes.ts:184` (`pub`) | sí · Alias ausente en Rust |
| GET | `/api/v1/provider-categories` | — | `public.routes.ts:192` (`pub`) | sí · Alias ausente en Rust |
| GET | `/api/v1/provider-seniority-ranges` | — | `public.routes.ts:203` (`pub`) | sí · Alias ausente en Rust |
| GET | `/api/v1/legal/documents` | — | `public.routes.ts:41` (`pub`) | sí · Ausente en Rust |
| GET | `/api/v1/orders/:orderId/pay-info` | — | `public.routes.ts:78` (`pub`) | sí · Alias ausente en Rust (tiene `/public/orders/{id}/pay-info`) |
| GET | `/api/v1/avatar/:token` | — | `public.routes.ts:214` (`pub`, rl 120/m) | sí · Ausente en Rust (media storage por token) |
| GET | `/api/v1/product-media/:token` | — | `public.routes.ts:234` (`pub`, rl 240/m) | sí · Ausente en Rust |
| GET | `/api/v1/legal/compliance-manifest` | — | `legal.routes.ts:398` (`pub`) | sí · Ausente en Rust |
| POST | `/api/v1/complaints` | — (usa `/public/complaints`) | `legal.routes.ts:557` (`pub`, rl 5/10m) | sí · Path distinto + sin rate-limit 5/10m en Rust |
| POST | `/api/v1/legal/eliminar-cuenta` | — | `legal.routes.ts:664` (`pub`, rl 5/10m) | sí · Ausente en Rust (flujo web ARCO Play Store) |
| POST | `/api/v1/public/agentic-leads` | — | `agenticLandingPage.routes.ts:18` (`pub`, leadLimiter) | sí · Ausente en Rust |
| GET | `/api/v1/public/cashier/:token/feed` | — | `cashierPage.routes.ts:29` (`pub` token revocable, rl) | sí · Ausente en Rust (rompe Caja en Vivo) |
| GET | `/api/v1/public/cashier/:token/stream` | — | `cashierPage.routes.ts:42` (`pub` token revocable, SSE) | sí · Ausente en Rust (rompe Caja en Vivo SSE) |
| GET | `/api/v1/onboarding/sessions/:id` | — | `onboarding.routes.ts:658` (`pub`) | sí · Ausente en Rust |
| GET | `/api/v1/auth/pin/status` | — | `security/pinRecovery.routes.ts:48` (`pub`) | sí · Ausente en Rust |
| POST | `/api/v1/auth/pin/recover` | — | `security/pinRecovery.routes.ts:269` (`pub`, authLimiter) | sí · Ausente en Rust (endpoint legado retirado/410) |
| GET | `/api/v1/auth/biometric-challenge` | — (usa `POST`) | `security/biometric.routes.ts:42` (`reqM`) | sí · Método distinto (`GET` vs `POST` STUB) |
| POST | `/api/v1/auth/sessions/relink` | — | `security/session.routes.ts:346` (`pub`, authLimiter) | sí · Ausente en Rust |
| POST | `/api/v1/auth/sessions/studio-logout` | — | `security/session.routes.ts:422` (`pub`) | sí · Ausente en Rust |
| POST | `/api/v1/auth/freeze` | — | `security/session.routes.ts:556` (`pub`/`reqM` + authLimiter) | sí · **Seguridad:** congelamiento de cuenta ausente en Rust |
| POST | `/api/v1/merchants/me/provider-profile` | — | `merchant.routes.ts:174` (`M`) | sí · Ausente en Rust |
| GET | `/api/v1/merchants/me/sync/version` | — | `merchant.routes.ts:426` (`M`) | sí · Ausente en Rust |
| GET | `/api/v1/merchants/me/score` | — | `merchant.routes.ts:760` (`M`) | sí · Ausente en Rust |
| DELETE | `/api/v1/merchants/me/devices/push-token` | — | `dailyCloseAndPush.routes.ts:43` (`M`) | sí · Ausente en Rust |
| GET | `/api/v1/merchants/me/ops/health` | — | `merchantV2.routes.ts:1556` (`M`) | sí · Ausente en Rust |
| POST | `/api/v1/merchants/me/pay360/enroll` | — | `merchantV2.routes.ts:1835` (`M`, rl 10/m) | sí · **Crítico dinero:** alta Partner 360 Pay ausente en Rust |
| GET | `/api/v1/payment-links/pos-points` | — | `paymentLink.routes.ts:295` (`reqM`) | sí · Ausente en Rust |
| POST | `/api/v1/payment-links/webhook` | — | `paymentLink.routes.ts:77` (`pub`, 410 retirado) | no (retirado 410) |
| POST | `/api/v1/webhooks/360pay` | — | `webhook.routes.ts:23` (HMAC `x-360pay-signature`, rl, B-01) | sí · **CRÍTICO P0:** webhook real de cobros 360 Pay AUSENTE en Rust! |
| POST | `/api/v1/webhooks/openpay` | — (solo `feature_off` si `!f.openpay`) | `webhook.routes.ts:240` (HMAC Openpay, `f:openpay`, B-01) | sí · **B-01/Openpay:** ausente en Rust cuando `f.openpay=1` |
| GET | `/api/v1/agent/webhook/whatsapp` | — (usa `/webhooks/whatsapp`) | `agent/webhooks.routes.ts:66` (`pub`, verify token, rl) | sí · Path distinto |
| POST | `/api/v1/agent/webhook/whatsapp` | — (usa `/webhooks/whatsapp`) | `agent/webhooks.routes.ts:79` (HMAC Meta, rl) | sí · Path distinto |
| POST | `/api/v1/agent/webhook/whatsapp/simulate` | — (usa `/agent/simulate-inbound`) | `agent/webhooks.routes.ts:187` (`M`, rl) | sí · Path distinto |
| POST | `/api/v1/agent/test-whatsapp` | — (usa `/whatsapp/test`) | `agentMetaSignup.routes.ts:241` (`M`, rl) | sí · Alias ausente en Rust |
| GET | `/api/v1/agent/meta/embedded-signup/callback` | — | `agentMetaSignup.routes.ts:326` (`pub` OAuth state) | sí · Ausente en Rust |
| POST | `/api/v1/store/me/products/bulk` | — | `store.routes.ts:724` (`M`) | sí · Ausente en Rust |
| PUT | `/api/v1/store/me/inventory/bulk` | — | `store.routes.ts:847` (`M`) | sí · Ausente en Rust |
| GET | `/api/v1/store/me/collections` | — | `store.routes.ts:1279` (`M`) | sí · Ausente en Rust |
| POST | `/api/v1/store/me/collections` | — | `store.routes.ts:1287` (`M`) | sí · Ausente en Rust |
| DELETE | `/api/v1/store/me/collections/:id` | — | `store.routes.ts:1312` (`M`) | sí · Ausente en Rust |
| GET | `/api/v1/store/me/analytics` | — | `store.routes.ts:1495` (`M`) | sí · Ausente en Rust |
| GET | `/api/v1/store/public/directory` | — | `store.routes.ts:1701` (`pub`) | sí · Ausente en Rust |
| GET | `/api/v1/store/public/:slug/agent-manifest.json` | — | `store.routes.ts:1802` (`pub`) | sí · Ausente en Rust |
| POST | `/api/v1/store/public/:slug/orders` | — | `store.routes.ts:1860` (`pub`, publicOrderLimiter) | sí · **Crítico comercio:** checkout público de tienda ausente en Rust |
| GET | `/api/v1/store/public/:slug/orders/:orderId` | — | `store.routes.ts:1967` (`pub`, poll limiter) | sí · **Crítico comercio:** polling de orden ausente en Rust |
| POST | `/api/v1/buyer/login` | — | `buyer.routes.ts:424` (`pub`, buyerLimiter) | sí · Ausente en Rust (usa `/auth/login`) |
| POST | `/api/v1/buyer/wallet/topup` | — | `buyer.routes.ts:492` (`B`, walletLimiter) | sí · Ausente en Rust |
| PUT | `/api/v1/buyer/agent/settings` | — | `buyer.routes.ts:564` (`B`) | sí · Ausente en Rust |
| POST | `/api/v1/buyer/agent/request` | — | `buyer.routes.ts:606` (`B`, walletLimiter) | sí · Ausente en Rust |
| POST | `/api/v1/buyer/agent/orders/:id/confirm` | — | `buyer.routes.ts:819` (`B`, walletLimiter) | sí · Ausente en Rust |
| POST | `/api/v1/buyer/agent/orders/:id/cancel` | — | `buyer.routes.ts:918` (`B`) | sí · Ausente en Rust |
| GET | `/api/v1/buyer/learned-preferences` | — (solo `DELETE`) | `buyer.routes.ts:1760` (`B`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/costs` | — | `internal.routes.ts:256` (`Adm`) | sí · **B-04:** reporte de gasto diario/mensual (WHATSAPP/GEMINI/DIDIT/SMS) ausente en Rust |
| POST | `/api/v1/internal/reconciliation/run` | — | `internal.routes.ts:62` (`Adm`) | sí · Ausente en Rust |
| POST | `/api/v1/internal/reconciliation/scheduled` | — | `internal.routes.ts:73` (`Adm`) | sí · Ausente en Rust |
| POST | `/api/v1/internal/maintenance/run` | — | `internal.routes.ts:78` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/reconciliation/runs` | — | `internal.routes.ts:82` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/complaints` | — | `internal.routes.ts:94` (`Adm`) | sí · En Rust quedó expuesto público en `/api/v1/public/complaints`! |
| POST | `/api/v1/internal/complaints/:code/respond` | — | `internal.routes.ts:103` (`Adm`) | sí · En Rust en `/office/complaints/{sheet}/resolve` sin auth |
| GET | `/api/v1/internal/audit/verify` | — | `internal.routes.ts:121` (`Adm`) | sí · En Rust público en `/api/v1/public/audit/verify` |
| POST | `/api/v1/internal/audit/anchor` | — | `internal.routes.ts:122` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/audit` | — | `internal.routes.ts:123` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/risk/rules` | — | `internal.routes.ts:126` (`Adm`) | sí · Ausente en Rust |
| PUT | `/api/v1/internal/risk/rules/:id` | — | `internal.routes.ts:131` (`Adm`+`SUPER`+DualControl) | sí · Ausente en Rust |
| GET | `/api/v1/internal/risk/lists` | — | `internal.routes.ts:154` (`Adm`) | sí · Ausente en Rust |
| POST | `/api/v1/internal/risk/lists` | — | `internal.routes.ts:156` (`Adm`+`SUPER`+DualControl) | sí · Ausente en Rust |
| DELETE | `/api/v1/internal/risk/lists/:kind/:value` | — | `internal.routes.ts:169` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/risk/reviews` | — | `internal.routes.ts:175` (`Adm`) | sí · Ausente en Rust |
| POST | `/api/v1/internal/risk/reviews/:linkId/resolve` | — | `internal.routes.ts:189` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/risk/metrics` | — | `internal.routes.ts:232` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/kyc` | — | `internal.routes.ts:236` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/kyc/face-metrics` | — | `internal.routes.ts:249` (`Adm`,`f:FACE_MATCH`) | sí · En Rust en `/office/kyc/face-metrics` |
| POST | `/api/v1/internal/kyc/:publicId/review` | — | `internal.routes.ts:262` (`Adm`) | sí · En Rust en `/office/merchants/{id}/kyc-review` (sin `identity_level` SQL) |
| GET | `/api/v1/internal/ruc-reviews` | — | `internal.routes.ts:327` (`Adm`) | sí · Ausente en Rust |
| POST | `/api/v1/internal/ruc-reviews/:merchantId/:decision` | — | `internal.routes.ts:335` (`Adm`) | sí · Ausente en Rust |
| POST | `/api/v1/internal/sessions/revoke` | — | `internal.routes.ts:356` (`Adm`+`SUPER`+DualControl) | sí · Ausente en Rust |
| GET | `/api/v1/internal/features` | — | `internal.routes.ts:388` (`Adm`) | sí · Ausente en Rust |
| PUT | `/api/v1/internal/features/:name` | — | `internal.routes.ts:390` (`Adm`+`SUPER`+DualControl) | sí · Ausente en Rust |
| POST | `/api/v1/internal/reminders/dispatch` | — | `internal.routes.ts:403` (`Adm`) | sí · Ausente en Rust |
| POST | `/api/v1/internal/payout-events` | — | `internal.routes.ts:409` (`Adm`+`SUPER`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/payout-events` | — | `internal.routes.ts:448` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/disputes` | — | `internal.routes.ts:458` (`Adm`) | sí · Ausente en Rust |
| POST | `/api/v1/internal/disputes/:id/resolve` | — | `internal.routes.ts:473` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/deletions` | — | `internal.routes.ts:514` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/ops/health` | — | `internal.routes.ts:522` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/golive-readiness` | — | `internal.routes.ts:590` (`Adm`) | sí · En Rust en `/office/golive-readiness` (sin auth!) |
| GET | `/api/v1/internal/ops/db-stats` | — | `internal.routes.ts:891` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/internal/ops/errors` | — | `internal.routes.ts:968` (`Adm`) | sí · Ausente en Rust |
| GET | `/api/v1/kyc/ruc/:ruc` | — | `provider.routes.ts:71` (`pub`) | sí · Módulo Proveedores ausente en Rust |
| POST | `/api/v1/businesses/confirm` | — | `provider.routes.ts:102` (`pub`+session_id) | sí · Módulo Proveedores ausente en Rust |
| POST | `/api/v1/kyc/requests` | — | `provider.routes.ts:213` (`pub`+session_id) | sí · Módulo Proveedores ausente en Rust |
| GET | `/api/v1/kyc/requests/:publicId` | — | `provider.routes.ts:264` (`session_id` en prod) | sí · Módulo Proveedores ausente en Rust |
| POST | `/api/v1/kyc/requests/:publicId/documents` | — | `provider.routes.ts:306` (`session_id`) | sí · Módulo Proveedores ausente en Rust |
| POST | `/api/v1/kyc/requests/:publicId/verification` | — | `provider.routes.ts:354` (`session_id` en prod) | sí · Módulo Proveedores ausente en Rust |
| PUT | `/api/v1/providers/activity` | — | `provider.routes.ts:377` (`Prov`) | sí · Módulo Proveedores ausente en Rust |
| PUT | `/api/v1/providers/location` | — | `provider.routes.ts:600` (`pub`) | sí · Módulo Proveedores ausente en Rust |
| PUT | `/api/v1/providers/notifications` | — | `provider.routes.ts:618` (`pub`) | sí · Módulo Proveedores ausente en Rust |
| GET | `/api/v1/providers/savings-estimate` | — | `provider.routes.ts:628` (`pub`) | sí · Módulo Proveedores ausente en Rust |
| PUT | `/api/v1/providers/settlement-account` | — | `provider.routes.ts:658` (`Prov`) | sí · Módulo Proveedores ausente en Rust |
| GET | `/api/v1/providers/orders` | — | `provider.routes.ts:703` (`Prov`) | sí · Módulo Proveedores ausente en Rust |
| PUT | `/api/v1/providers/avatar` | — | `provider.routes.ts:771` (`Prov`, rl) | sí · Módulo Proveedores ausente en Rust |
| DELETE | `/api/v1/providers/avatar` | — | `provider.routes.ts:795` (`Prov`) | sí · Módulo Proveedores ausente en Rust |
| GET | `/api/v1/providers/me` | — | `provider.routes.ts:806` (`Prov`) | sí · Módulo Proveedores ausente en Rust |
| POST | `/api/v1/providers/logout` | — | `provider.routes.ts:839` (`Prov`) | sí · Módulo Proveedores ausente en Rust |
| POST | `/api/v1/providers/activate` | — | `provider.routes.ts:847` (`Prov`) | sí · Módulo Proveedores ausente en Rust |
| GET | `/api/v1/providers/recommended` | — | `provider.routes.ts:873` (`pub`) | sí · Módulo Proveedores ausente en Rust |
| GET | `/api/v1/providers/affiliated` | — | `provider.routes.ts:896` (`pub`) | sí · Módulo Proveedores ausente en Rust |
| GET | `/api/v1/providers/by-qr` | — | `provider.routes.ts:931` (`pub`, qrLimiter) | sí · Módulo Proveedores ausente en Rust |
| POST | `/api/v1/providers/payments/session` | — | `providerPayments.routes.ts:65` (`Prov`+PIN, rl) | sí · Módulo Proveedores ausente en Rust |
| POST | `/api/v1/ucp/agents/register` | — | `agentProtocol.routes.ts:1590` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/api/v1/ucp/stores` | — | `agentProtocol.routes.ts:1616` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/api/v1/ucp/stores/:slug` | — | `agentProtocol.routes.ts:1639` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/api/v1/ucp/stores/:slug/catalog` | — | `agentProtocol.routes.ts:1646` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| POST | `/api/v1/ucp/stores/:slug/quote` | — | `agentProtocol.routes.ts:1658` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| POST | `/api/v1/ucp/orders` | — | `agentProtocol.routes.ts:1665` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/api/v1/ucp/orders/:id/payment` | — | `agentProtocol.routes.ts:1672` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/api/v1/ucp/orders/:id` | — | `agentProtocol.routes.ts:1679` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/api/v1/ucp/merchants/search` | — | `agentProtocol.routes.ts:1686` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/api/v1/ucp/catalog/search` | — | `agentProtocol.routes.ts:1698` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| POST | `/api/v1/ucp/checkouts` | — | `agentProtocol.routes.ts:1717` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/api/v1/ucp/checkouts/:id` | — | `agentProtocol.routes.ts:1724` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| PATCH | `/api/v1/ucp/checkouts/:id` | — | `agentProtocol.routes.ts:1731` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| POST | `/api/v1/ucp/checkouts/:id/complete` | — | `agentProtocol.routes.ts:1738` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| POST | `/api/v1/ucp/checkouts/:id/cancel` | — | `agentProtocol.routes.ts:1745` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| POST | `/api/v1/ucp/orders/:id/cancel` | — | `agentProtocol.routes.ts:1752` (`pub`, rl) | sí · Protocolo UCP ausente en Rust |
| GET | `/mcp` | — | `agentProtocol.routes.ts:1778` (`pub`) | sí · Metadata/SSE MCP ausente en Rust |
| DELETE | `/mcp` | — | `agentProtocol.routes.ts:1824` (`pub`) | sí · Cierre sesión MCP ausente en Rust |
| GET | `/.well-known/oauth-protected-resource` | — | `mcpOAuth.routes.ts:313` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-protected-resource/mcp/buyer` | — | `mcpOAuth.routes.ts:322` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-protected-resource/mcp/store` | — | `mcpOAuth.routes.ts:325` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-protected-resource/mcp/merchant` | — | `mcpOAuth.routes.ts:328` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-protected-resource/mcp` | — | `mcpOAuth.routes.ts:331` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-protected-resource/api/v1/mcp` | — | `mcpOAuth.routes.ts:334` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-authorization-server` | — | `mcpOAuth.routes.ts:357` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-authorization-server/mcp` | — | `mcpOAuth.routes.ts:360` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-authorization-server/mcp/buyer` | — | `mcpOAuth.routes.ts:363` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-authorization-server/mcp/store` | — | `mcpOAuth.routes.ts:366` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/oauth-authorization-server/mcp/merchant` | — | `mcpOAuth.routes.ts:369` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/.well-known/openid-configuration` | — | `mcpOAuth.routes.ts:372` (`pub`) | sí · OAuth 2.1 MCP ausente en Rust |
| POST | `/oauth/register` | — | `mcpOAuth.routes.ts:381` (`pub`, oauthLimiter) | sí · OAuth 2.1 MCP ausente en Rust |
| GET | `/oauth/authorize` | — | `mcpOAuth.routes.ts:564` (`pub`, oauthLimiter) | sí · OAuth 2.1 MCP ausente en Rust |
| POST | `/oauth/authorize` | — | `mcpOAuth.routes.ts:620` (`pub`, oauthLimiter) | sí · OAuth 2.1 MCP ausente en Rust |
| POST | `/oauth/token` | — | `mcpOAuth.routes.ts:808` (`pub`, oauthLimiter) | sí · OAuth 2.1 MCP ausente en Rust |
| POST | `/oauth/revoke` | — | `mcpOAuth.routes.ts:1004` (`pub`, oauthLimiter) | sí · OAuth 2.1 MCP ausente en Rust |
| POST | `/api/v1/dev/reset-pin` | — | `dev.routes.ts:12` (solo `!isProd`) | no (solo dev) |
| POST | `/api/v1/dev/reset-accounts` | — | `dev.routes.ts:43` (solo `!isProd`) | no (solo dev) |
| POST | `/api/v1/dev/set-test-pin` | — | `dev.routes.ts:64` (solo `!isProd`) | no (solo dev) |
| POST | `/api/v1/dev/provider-token` | — | `dev.routes.ts:114` (solo `!isProd`) | no (solo dev) |
| GET | `/` | — (SPA fallback) | `app.ts:453` (`pub`, 302 `/studio`) | sí · Rust sirve SPA en `/`; Express redirige 302 a `/studio` |
| GET | `/.well-known/security.txt` | — | `app.ts:390` (`pub`) | sí · Ausente en Rust |
| GET | `/pay/:code` | — | `payPage.routes.ts:729` (`pub`, HTML, B-01) | sí · **Crítico POS:** Rust solo tiene `/pay/order/{id}`, NO `/pay/:code`! |
| GET | `/pay/:code/og.svg` | — | `payPage.routes.ts:706` (`pub`, SVG) | sí · Ausente en Rust |
| GET | `/pay/order/:orderId/og.svg` | — | `payPage.routes.ts:652` (`pub`, SVG) | sí · Ausente en Rust |
| GET | `/caja/:token` | — | `cashierPage.routes.ts:149` (`pub`, HTML) | sí · Ausente en Rust |
| GET | `/caja/:token/manifest.webmanifest` | — | `cashierPage.routes.ts:117` (`pub`) | sí · Ausente en Rust |
| GET | `/t/assets/:file` | — | `storePage.routes.ts:64` (`pub`) | sí · Ausente en Rust |
| GET | `/t/:slug/theme.css` | — | `storePage.routes.ts:86` (`pub`) | sí · Ausente en Rust |
| GET | `/t/:slug/og.svg` | — | `storePage.routes.ts:107` (`pub`) | sí · Ausente en Rust |
| GET | `/t/:slug/manifest.webmanifest` | — | `storePage.routes.ts:130` (`pub`) | sí · Ausente en Rust |
| GET | `/studio` | — | `studioPage.routes.ts:79` (`pub`, HTML) | sí · Rust sirve SPA en fallback, no SSR `/studio` |
| GET | `/studio/assets/:file` | — | `studioPage.routes.ts:58` (`pub`) | sí · Ausente en Rust |
| GET | `/app` | — | `webAppPage.routes.ts:34` (`pub`, HTML) | sí · Ausente como ruta dedicada (SPA fallback) |
| GET | `/app/{*splat}` | — | `webAppPage.routes.ts:62` (`pub`, HTML) | sí · Ausente como ruta dedicada (SPA fallback) |
| GET | `/agentic` | — (usa `/landing/agentic`) | `agenticLandingPage.routes.ts:65` (`pub`, HTML) | sí · Path distinto |
| GET | `/agentic/sandbox` | — | `agenticLandingPage.routes.ts:806` (`pub`, HTML) | sí · Ausente en Rust |
| GET | `/ops` | — | `opsPage.routes.ts:549` (`pub`, HTML + client admin token) | sí · Ausente en Rust |
| GET | `/legal/transferencias-internacionales` | — | `legal.routes.ts:330` (`pub`, HTML) | sí · Ausente en Rust |
| GET | `/legal/rnpdp` | — | `legal.routes.ts:349` (`pub`, HTML) | sí · Ausente en Rust |
| GET | `/libro-de-reclamaciones` | — (usa `/landing/...`) | `legal.routes.ts:489` (`pub`, HTML) | sí · Path distinto |
| GET | `/legal/libro-de-reclamaciones` | — (usa `/landing/...`) | `legal.routes.ts:493` (`pub`, HTML) | sí · Path distinto |
| GET | `/legal/reclamaciones` | — | `legal.routes.ts:497` (`pub`, HTML) | sí · Ausente en Rust |
| GET | `/reclamaciones` | — | `legal.routes.ts:501` (`pub`, HTML) | sí · Ausente en Rust |
| GET | `/legal/eliminar-cuenta` | — | `legal.routes.ts:633` (`pub`, HTML) | sí · Ausente en Rust |
| GET | `/fonts/kuota-fonts.css` | — | `seo.routes.ts:63` (`pub`) | sí · Ausente en Rust |
| GET | `/fonts/:file` | — | `seo.routes.ts:69` (`pub`) | sí · Ausente en Rust |
| GET | `/brand/:file` | — | `seo.routes.ts:79` (`pub`) | sí · Ausente en Rust |
| GET | `/kuota-icon.svg` | — | `seo.routes.ts:101` (`pub`) | sí · Ausente en Rust |
| GET | `/favicon.svg` | — | `seo.routes.ts:109` (`pub`) | sí · Ausente en Rust |
| GET | `/apple-touch-icon.png` | — | `seo.routes.ts:117` (`pub`) | sí · Ausente en Rust |
| GET | `/favicon.ico` | — | `seo.routes.ts:125` (`pub`) | sí · Ausente en Rust |
| GET | `/robots.txt` | — | `seo.routes.ts:148` (`pub`) | sí · Ausente en Rust |
| GET | `/sitemap.xml` | — | `seo.routes.ts:174` (`pub`) | sí · Ausente en Rust |

---

## 3. Lista priorizada de huecos críticos Express → Rust y contratos divergentes

### P0 — Bloqueantes de dinero real, seguridad y cumplimiento (Lanzamiento)
1. **Webhook 360 Pay y afiliación Partner ausentes en Rust:** Faltan `POST /api/v1/webhooks/360pay` (`webhook.routes.ts:23`) y `POST /api/v1/merchants/me/pay360/enroll` (`merchantV2.routes.ts:1835`). Además `POST /api/v1/payment-links` en Rust solo genera link local en docstore (sin `idempotent`, antifraude, step-up ni llamada live a 360 Pay), y falta SSR `GET /pay/:code` (`payPage.routes.ts:729`) — `payments.rs:116` apunta a `/pay/link/{id}` y `create_bulk_links` apunta a `/pay/{id}`, ninguno existe en `mod.rs`!
2. **Endpoints Rust sin autenticación (`NOAUTH!`) y con PII/mutación:**
   - **Admin (`office.rs`):** `GET /office/overview`, `/office/golive-readiness`, `/office/merchants` (teléfonos, RUC, KYC), `POST /office/complaints/{sheet}/resolve`, `/office/leads`, `/office/leads/{id}/stage` **NO** llaman `require_admin`. (Solo `plan`, `kyc-approve`, `kyc-review`, `kyc/face-metrics` lo llaman.)
   - **Portales sin auth:** `studio.rs`, `growth.rs`, `contenido.rs`, `cx.rs` (incluye `POST /cx/livekit/token` que firma JWT LiveKit y webhooks SIP/LiveKit sin firma!), `archify.rs` (escaneo HTTPS saliente) no tienen auth alguna.
   - **Reclamaciones públicas:** `GET /api/v1/public/complaints` expone reclamaciones sin `require_admin`.
   - **PII / IDOR / XSS en `compat_*`:** `POST /merchants/me/contacts/lookup` (enumeración de teléfonos sin auth ni rate-limit), `GET /agent/conversations/{id}` (devuelve `agent_conversations` globales sin auth), `GET /merchants/me/boletas/{id}/pdf` (HTML con `{id}` sin escapar → XSS reflejado, sin auth).
   - **Ruta dev activa en producción:** `POST /api/v1/dev/settle-pending` está montada siempre en `mod.rs:200` (Express solo si `!config.isProd`).
   - **Biometría, integridad y ~40 rutas de comercio/tienda/agente/comprador/fase 4/crédito** apuntan a stubs sin auth (`biometric_stub_ok`, `buyer_simple_ok`, `buyer_empty_list`, `verify_integrity`, `payment_limits`, `devices`, `refund`, `dispute`, `store/me/orders/*/accept|reject|ship|deliver|fulfill`, `buyer/pin/change`, `buyer/logout`, `credit/*`, `bnpl/*`).
3. **B-01 (`sandbox_blocked` → `503 SANDBOX_BLOCKED_IN_PRODUCTION`) incompleto en Rust:**
   - **OK en Rust:** `POST /payment-links`, `POST /payment-links/{id}/pay-sandbox`, `POST /sandbox/360pay/pay`, `POST /sandbox/360pay/pay-order` retornan `503`.
   - **FALTA en Rust:** `GET /pay/order/{order_id}` SSR (`store.rs:381`, Express sí devuelve 503 HTML en `payPage.routes.ts:675`), `POST /payment-links/bulk`, `POST /payment-links/{id}/issue`, `POST /payment-links/{id}/sync-360pay`, `POST /sandbox/openpay/pay` (cuando `f:openpay=1` es `buyer_simple_ok` sin chequeo!), y `GET /api/v1/health/deep` devuelve HTTP **200** (aunque `ok:false`) en vez de **503** cuando `sandbox_blocked` o `!pg_ok`.
4. **B-03 (OTP honesto `502 OTP_DELIVERY_FAILED`) y seguridad OTP:**
   - `send_otp` (`compat_auth.rs:224`) y `start_otp_pin_recovery` SÍ responden `502` en prod sin entrega real Meta y no exponen `dev_code`.
   - **Brecha grave:** OTPs viven solo en RAM (`state.store.otps`, no en `public.phone_otps`), sin `expires_at` check, sin límite de 5 intentos (`OTP_LOCKED` 429), y `complete_otp_pin_recovery` (`compat_auth.rs:1543`) **no borra/marca como usado el OTP** (reutilizable para resetear PIN).
5. **B-04 (`identity_level`, `otp_send_log`, `usage_counters`, `/internal/costs`):**
   - **Cero referencias** a `identity_level`, `otp_send_log`, `usage_counters` ni `/internal/costs` en todo `kuota-rs/crates/kuota-server/src/**`.
   - Faltan topes OTP por teléfono (60 s, 5/h, 10/día) y global diario persistidos en DB.
   - Falta gate `IDENTITY_LEVEL_2_REQUIRED` en `/credit/line` y `/credit/purchases` (cuando `f:credit=1`).
   - Falta reporte de gasto `GET /api/v1/internal/costs` (y el resto de los **36** endpoints `/api/v1/internal/*`, incluidos `risk/*`, `disputes`, `payout-events`, `ruc-reviews`, `deletions`, `ops/db-stats`, `ops/errors`, `audit/anchor`, `sessions/revoke`, `features/:name` con `requireDualControl`).
   - Caps diarios de Didit (`didit_per_merchant_daily_cap`, `didit_global_daily_cap`) existen en `config.rs`/`kyc.rs` pero sin tabla `usage_counters` SQL ni telemetría en `/health/deep`.

### P1 — Brechas funcionales de producto y protocolos
6. **Checkout público de tienda y Caja en Vivo:** Faltan `POST /api/v1/store/public/:slug/orders`, `GET /api/v1/store/public/:slug/orders/:orderId`, `GET /api/v1/store/public/directory`, `GET /api/v1/store/public/:slug/agent-manifest.json`, `/api/v1/store/me/collections*`, `/products/bulk`, `/inventory/bulk`, `/analytics`, y todo Caja en Vivo (`/api/v1/public/cashier/:token/{feed,stream}`, `/caja/:token`).
7. **MCP / UCP / OAuth 2.1:** Express expone **28 tools MCP** (protocolo `2025-06-18`, Streamable HTTP `GET/POST/DELETE`, `/mcp/store`, `/mcp/merchant`, `/mcp/buyer`, `/mcp/c/:token`), **16 endpoints `/api/v1/ucp/*`** y **17 endpoints OAuth 2.1/OIDC** (`/.well-known/oauth-*`, `/oauth/{register,authorize,token,revoke}`). Rust solo expone `POST /mcp`, `POST /api/v1/mcp` y `GET /.well-known/ucp` con **3 tools** (`2025-03-26`, sin OAuth ni auth de conector; `merchant_mcp_connectors` reporta erróneamente `"tools_count": 7`).
8. **Rutas de divergencia de path entre Express y Rust:** WhatsApp webhook (`/api/v1/webhooks/whatsapp` vs `/api/v1/agent/webhook/whatsapp`), simulador (`/api/v1/agent/simulate-inbound` vs `/api/v1/agent/webhook/whatsapp/simulate`), quejas (`POST /api/v1/public/complaints` vs `POST /api/v1/complaints`), método de challenge biométrico (`POST` vs `GET /api/v1/auth/biometric-challenge`), `POST /api/v1/merchants/me/sales/ocr` (en Rust crea venta manual sin OCR).
9. **Banderas `KUOTA_FEATURE_*` (paridad parcial):** Ambos backends comparten las 8 variables (`CX_VOICE`, `OPENPAY`, `OPENWA`, `FACE_MATCH`, `TIKTOK`, `OFFICE`, `ARCHIFY`, `CREDIT`) por defecto `0` en prod (`detect_production` en Rust incluye `RAILWAY_ENVIRONMENT_NAME`/`RAILWAY_ENVIRONMENT`). Divergencias: `GET /api/v1/office/kyc/face-metrics` en Rust depende de `office` (en Express `/internal/kyc/face-metrics` depende de `FACE_MATCH`); `POST /api/v1/webhooks/openpay` en Rust no tiene handler ni cuando `f.openpay=1`.
10. **Módulo Proveedores (22 rutas), Comprador extras (6), Auth extras (4), Legal/ARCO web (2), SEO (9):** Ausentes en Rust (`provider.routes.ts` + `providerPayments.routes.ts`, `/buyer/login`, `/buyer/wallet/topup`, `/buyer/agent/{settings,request,orders/:id/confirm,orders/:id/cancel}`, `/buyer/learned-preferences` GET, `/auth/freeze`, `/auth/pin/status`, `/auth/sessions/relink`, `/auth/sessions/studio-logout`, `/legal/eliminar-cuenta`, `/legal/compliance-manifest`).

### P2 — Operativa / dev / cosmético
11. `POST /api/v1/merchants/me/kyc/documents` y `/onboarding/*` usan **8 MB** en Rust vs **7.5 MB** en Express (resto API: **4 MB** en Rust vs **128 KB** / **2.5 MB** en Express).
12. `GET /api/v1/auth/sessions/from-device` / `DELETE /auth/sessions/current` / `PUT /store/me` (sin `persist_doc`) / `POST /dev/settle-pending`.

---

## 4. Rutas exclusivas de Rust (61 — resumen por superficie)

- **Portales ecosistemas nuevos (34 rutas):**
  - `kuota-studio` (`3`, siempre ON, `NOAUTH!`): `GET /api/v1/studio/overview`, `PUT /api/v1/studio/theme`, `POST /api/v1/studio/orders/{order_id}/status`.
  - `kuota-growth` (`5`, siempre ON, `NOAUTH!`): `GET /api/v1/growth/overview`, `POST /api/v1/growth/campaigns`, `POST .../redeem`, `POST /api/v1/growth/leads`, `POST .../stage`.
  - `kuota-contenido` (`4`, siempre ON, `NOAUTH!`): `GET/POST /api/v1/contenido/posts`, `POST .../status`, `POST /api/v1/contenido/generate`.
  - `kuota-office` (`10`, `f:office`, 4 con `Adm` y 6 `NOAUTH!`): `overview`, `golive-readiness`, `merchants`, `merchants/{id}/{plan,kyc-approve,kyc-review}`, `kyc/face-metrics`, `complaints/{sheet}/resolve`, `leads`, `leads/{id}/stage`.
  - `kuota-cx` (`7`, `f:cx_voice`, `NOAUTH!`): `overview`, `calls`, `calls/{id}/resolve`, `voice/turn`, `livekit/token`, `livekit/webhook`, `sip/event`.
  - `kuota-arch` (`4`, `f:archify`, `NOAUTH!`): `audits`, `audits/run`, `audits/{id}/export`, `scan-url`.
  - Quejas públicas (`1`, siempre ON, `NOAUTH!`): `GET /api/v1/public/complaints` (+ `POST` path alternativo).
- **Landings SSR Rust (9 rutas HTML):** `/landing`, `/landing/payments`, `/landing/rocki`, `/landing/agentic`, `/landing/comprar-con-ia`, `GET/POST /landing/libro-de-reclamaciones`, `/landing/privacidad`, `/landing/terminos`.
- **API Core / Auth / Utilidades Rust-only (18):** `auth/{register,login,logout}`, `POST auth/biometric-challenge`, `public/audit/verify`, `onboarding/sunat/{ruc}`, `merchants/me/sales/ingest-notification`, `merchants/me/kyc` (GET), `pricing/compute`, `payment-links/{id}/pay-sandbox`, `lens/gtin/{code}`, `GET/POST webhooks/whatsapp`, `GET agent/config`, `agent/simulate-inbound`, `PUT buyer/me/limits`, `POST buyer/orders` (además `POST /api/v1/public/complaints` ya contado arriba = **61** exactas).

---

## 5. Notas de rutas SSR / HTML / estáticas y multi-mounts (`app.ts` vs `mod.rs`)

### Multi-mounts en `backend/src/app.ts` (multiplican aliases en Express)
- `publicRouter` (`app.ts:252-255`): montado **4 veces** en `/api/v1`, `/api/v1/public`, `/api/v1/catalogs` y `/api/v1/legal` (los paths de sus 15 handlers responden bajo los 4 prefijos).
- `providerRouter` (`app.ts:291-295`): montado **5 veces** en `/api/v1/providers`, `/api/v1/businesses`, `/api/v1/kyc`, `/api/v1` y `/api/v1/geo` (25 handlers accesibles bajo los 5 prefijos; solo se contaron en su prefijo canónico).
- `mcpRouter` (`app.ts:266, 466-470`): montado **6 veces**: `/api/v1/mcp`, `/mcp`, `/mcp/buyer` (OAuth 2.1 buyer), `/mcp/store` (OAuth 2.1 merchant), `/mcp/merchant` (OAuth 2.1 merchant) y `/mcp/c/:token` (conector 1-clic).
- `storePageRouter` (`app.ts:450-451`): montado **2 veces**: `/t` y `/tienda`.
- `merchantRouter` (`app.ts:259`): anida `merchantV2Router` (`merchant.routes.ts:870`), que a su vez anida `dailyCloseAndPushRouter` (`merchantV2.routes.ts:45`).
- `agentRouter` (`app.ts:275`): anida `agentMetaSignupRouter`, `agentConfigRouter`, `agentConversationsRouter` y `agentWebhooksRouter`.
- `authRouter` (`app.ts:257`): anida `sessionRouter`, `pinRecoveryRouter` y `biometricRouter`.
- `FEATURE_OFF` en Express (`app.ts:268-285`): `OPENWA` (`/api/v1/agent/openwa`, `/api/v1/openwa`), `CX_VOICE` (`/api/v1/cx`), `TIKTOK` (`/api/v1/tiktok`), `OFFICE` (`/api/v1/office`), `ARCHIFY` (`/api/v1/archify`), `FACE_MATCH` (`/api/v1/kyc/face-match`), `CREDIT` (`/api/v1/credit` + `/merchants/me/bnpl` dentro de `phase4.routes.ts:456`), `OPENPAY` (`/api/v1/webhooks/openpay`, `/api/v1/sandbox/openpay`).

### Rutas SSR / HTML / estáticas comparadas
- **Express:** `/pay/:code`, `/pay/:code/og.svg`, `/pay/order/:orderId`, `/pay/order/:orderId/og.svg`, `/caja/:token` (+ `manifest.webmanifest`), `/t/:slug` + `/tienda/:slug` (+ `assets`, `theme.css`, `og.svg`, `manifest.webmanifest`), `/studio` (+ `assets`), `/app` + `/app/{*splat}` (+ `express.static` de `WEBAPP_DIR`), `/agentic` + `/agentic/sandbox`, `/ops`, `/kyc/callback`, `/legal/{privacidad,terminos,transferencias-internacionales,rnpdp,libro-de-reclamaciones,reclamaciones,eliminar-cuenta}`, `/libro-de-reclamaciones`, `/reclamaciones`, `/`, `/.well-known/security.txt`, `/.well-known/assetlinks.json`, `/fonts/*`, `/brand/*`, `/kuota-icon.svg`, `/favicon.{svg,ico}`, `/apple-touch-icon.png`, `/robots.txt`, `/sitemap.xml`.
- **Rust (`mod.rs:416-442`):** Solo `GET /.well-known/ucp`, `/.well-known/assetlinks.json`, `/kyc/callback`, `/legal/{privacidad,terminos}`, `/landing{,/payments,/rocki,/agentic,/comprar-con-ia,/libro-de-reclamaciones [GET+POST],/privacidad,/terminos}`, `/t/{slug}`, `/pay/order/{order_id}`, más **`fallback_service(ServeDir(web_dist_dir).not_found_service(ServeFile(index.html)))`** para servir la SPA compilada (`crates/kuota-web/dist`). En consecuencia, cualquier ruta SSR faltante en Rust (`/pay/:code`, `/caja/:token`, `/ops`, `/robots.txt`, `/sitemap.xml`, `/.well-known/oauth-*`) cae silenciosamente al `index.html` de la SPA (HTTP 200 HTML en vez de 404/JSON/CSS/SVG)!
- **Middleware global `app.ts` sin equivalente idéntico en Rust:** bloqueo `KUOTA_EXPRESS_BLOCK_MONEY_WRITES` (Frente 6, exclusivo Express), `KUOTA_MIN_APP_VERSION_CODE` (`426 APP_UPDATE_REQUIRED`, ausente en Rust), límites de body granulares (`128kb` / `2.5mb` / `7.5mb` en Express vs `4mb` / `8mb` en Rust), rate limit (`600/min` global + limiters finos por ruta + Upstash Redis en Express vs `300/min` en `RwLock<HashMap>` en memoria en Rust, `security.rs:58`), y aviso crítico `express_mobile_request_warning`.

*(Fin de PARTE 2/2 — Todos los 526 pares únicos + 11 wildcards `feature_off` verificados directamente desde el código fuente.)*
