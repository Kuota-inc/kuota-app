# Arquitectura de Kuota (`v5.25.0`)

## Visión general

```text
┌──────────────────────────────┐     HTTPS (SSL pinning + HSTS)     ┌────────────────────────────────────────┐
│ App Android (pe.kuota.app)   │ ─────────────────────────────────▶ │ Backend 100 % Rust (kuota-rs · Railway)│
│  React 19 + Vite + Capacitor │                                    │  Axum 0.8 + Tokio + SQLx (69 mig.)     │
│  Kotlin OS shell + Rust JNI  │ ◀───────────────────────────────── │  kuota-app-production.up.railway.app   │
│  (libkuota_android_jni.so)   │                                    └──────────┬──────────────────┬──────────┘
└──────────────────────────────┘                                               │                  │
         ▲                                                                     ▼                  ▼
         │ QR / Link / MCP / Web App                                ┌────────────────────┐  ┌─────────────────────────────┐
┌────────┴─────────────────────┐                                    │ PostgreSQL 18      │  │ Integraciones & Servicios   │
│ Portales Vercel Fluid Compute│                                    │  esquema public    │  │  360 Pay (cobros, HMAC)     │
│  kuota-studio.vercel.app     │  (paridad Express 5 · 68 mig.)     │  esquema payments  │  │  Didit v3 (KYC + liveness)  │
│  kuota-contenido.vercel.app  │  (CRM Growth + Feature Tracker)    │  + Upstash Redis   │  │  kuota-face-worker (Rust)   │
│  kuota-growth-office.vercel  │  (Oficina Pixel GBA)               └────────────────────┘  │  Decolecta (RENIEC / SUNAT) │
│  kuota-cx.vercel.app         │  (Consola CX + LiveKit)                                    │  Gemini Vision (Kuota Lens) │
│  auditoria-archify.vercel    │  (Portal Archify + PIN)                                    │  Meta WhatsApp / Resend     │
│  kuota.pro (Astro landing)   │                                                            │  Firebase FCM / Sentry      │
└──────────────────────────────┘                                                            └─────────────────────────────┘
```

## Backend 100 % Rust (`kuota-rs/`, producción en Railway)

Monorepo Rust edición 2024 con `#![forbid(unsafe_code)]` en todos los crates salvo el mínimo FFI en `kuota-android-jni` (ver [kuota-rs/README.md](../kuota-rs/README.md)):

- **`kuota-core`**: dominio compartido (Native + `wasm32` + Android JNI): tarifas `1 % + IGV` (mín. `S/ 4.50 + IGV`), validador Yape/Plin/Bancos, RUC/DNI/CCI, PIN, Guardrails Comprador Fase 1, Kuota Lens GS1 Mod-10 y conciliación bancaria.
- **`kuota-crypto`**: criptografía interoperable byte a byte con Node.js (`AES-256-GCM`, `scrypt$16384$8$1` sobre `HMAC-SHA256`, `safe_equal`, `AuditChain` WORM).
- **`kuota-server`**: Axum 0.8 + Tokio + SQLx (`69` migraciones en `kuota-rs/migrations/`), SSE 10K+, `ETag/304`, APIs v2/v3/Phase4 1:1 (gastos con `tags`/`note`/`occurred_at`, KYC Didit v3 + Decolecta, MCP `/mcp`, UCP `/.well-known/ucp`, Storefront SSR `/t/:slug`, Studio, Office protegido incondicionalmente con `X-Admin-Token`, Growth, Contenido, CX Voice + LiveKit JWT HS256, Archify y Landing SSR 0-JS `/landing/*`).
- **`kuota-android-jni`**: `libkuota_android_jni.so` (`arm64-v8a`, `armeabi-v7a`, `x86_64`) enlazado desde `KuotaRustBridge.kt` y `KuotaRustPlugin.kt`.
- **`kuota-face-worker`**: microservicio privado aislado en Rust (`Dockerfile.kuota-face-worker`) detrás de `KUOTA_LOCAL_FACE_MATCH_MODE=OFF|SHADOW|PREFILTER` (`YuNet` + `Umeyama` + `AuraFace-v1/SFace` vía `ort`, HMAC-SHA256 inter-servicio, CLI `eval_far_frr`, cero persistencia biométrica).
- **`kuota-web`**: SPA Leptos 0.8 + WASM de las 7 suites.

## Paridad Backend Express 5 (`backend/`, Vercel Fluid Compute)

- **Servidor:** `src/app.ts` arma Express 5 (HSTS, CSP, CORS por lista, rate-limit distribuido Upstash Redis) y monta los módulos en `src/routes/`: onboarding, security, merchant, fiadoExpenses (`tags`/`note`/`occurred_at`), credit, paymentLink, payPage, webhook (360 Pay, Didit, Meta WhatsApp), provider, agent, buyer/MCP/UCP, internal/ops (`golive-readiness`, `errors`, `db-stats`, KYC review), legal (Ley 29733 + Libro de Reclamaciones INDECOPI) y public.
- **Base de datos:** `backend/migrations/*.sql` (`68` migraciones, aplicables con `KUOTA_AUTO_MIGRATE=1`; desarrollo y pruebas en PGlite embebido; producción en PostgreSQL 18 / Supabase + PgBouncer):
  - Esquema `public`: personas, comercios, compradores, proveedores, catálogo, ventas, gastos, KYC, consentimientos biométricos (`legal_consents`), telemetría facial sin PII (`kyc_face_evaluations` con purga a 180 días), notificaciones y reclamos.
  - Esquema `payments`: zona de dinero aislada (`kuota_payments_app` con privilegio mínimo) para links, órdenes 360 Pay, sesiones, límites, bitácora WORM encadenada y conciliación.

## Identidad, perfiles y sesiones

- Una **persona** puede operar perfil **Emprendedor / Comercio**, **Proveedor** y **Comprador** enlazados al mismo celular y **un solo PIN** (cambio 1-toque sin repetir OTP vía `/api/v1/buyer/activate-from-merchant`).
- **Emprendedor:** token de identidad por dispositivo (`X-Merchant-Id`, `X-Merchant-Token`, `X-Device-Id`) en Android Keystore + sesión de cobros (`Authorization: Bearer`) con step-up para operaciones sensibles.
- **Proveedor:** `X-Provider-Id` + `X-Provider-Token`, sesión única por cuenta con rotación automática de token.
- **Comprador Agentic (Fase 1 ON):** hard-gate obligatorio de límites de gasto con PIN (`412 BUYER_LIMITS_REQUIRED`), máximo 3 órdenes abiertas e idempotencia automática de 5 minutos (`order_intent_hash`), 100 % sobre órdenes 360 Pay (Modo A cero custodia).
- **RUC como llave:** RUC 10 validado contra DNI / Decolecta; RUC 20 con verificación y revisión en Office (`X-Admin-Token`).

## Dinero (reglas invariantes)

- **Céntimos enteros obligatorios:** todo monto se guarda y opera como entero (`amount_cents` / `BigInt` en frontend, `i64` en Rust), moneda exclusiva `PEN` (`S/`). Nunca se usan floats para persistir ni acumular dinero; el formato `es-PE` (`S/ 1,250.50`) es solo de presentación.
- **Tarifas KuotaPay:** Yape/Plin `0 %`; tarjeta 360 Pay `1 % + IGV` (mín. `S/ 4.50 + IGV`), abono en `48 h hábiles`, topes por plan (`Freemium`, `Basic`, `Pro`).
- **Confirmación de pago:** el pago con tarjeta se confirma exclusivamente por webhook firmado de 360 Pay (HMAC-SHA256, anti-replay, idempotente).
- **Score único:** `computeScore` (300–900) es la única fuente de verdad del puntaje, separada de los niveles de crédito (`Brote` → `Cosecha`).

## App (`frontend/`)

- **React 19 + Vite + TypeScript + Tailwind 4 + `docs/DESIGN.md`.** Conserva íntegra la interfaz pulida original de Kuota (Welcome, `YapePinPad`, Home v2, Ventas, pantalla **Anotar gasto** `v5.25.0`, Cobrar, Agente, Cuenta, Comprador y **Kuota Lens IA v2 GS1**).
- **Android nativo (`frontend/android/…/pe/kuota/app/`, Kotlin + JNI Rust):** `KuotaRustBridge.kt` / `KuotaRustPlugin.kt`, `KuotaVaultPlugin` (Keystore), `KuotaBiometricPlugin`, `KuotaSecurePlugin` (`FLAG_SECURE`), `KuotaNotificationService` (listener Yape/Plin/Bancos + Audio v3 + Widget) y Google Play Integrity.
- **Red:** `network_security_config.xml` exige HTTPS y fija pines de CA raíz (revisar antes del vencimiento `2027-12-31`).

## Calidad y CI

GitHub Actions valida en cada PR/push: `npm run check` (tipos + `234` pruebas backend en PGlite/Postgres + lint `oxlint` + pruebas frontend), `Kuota Rust CI` (`cargo test` en todos los crates + compilación `wasm32`), build Android/iOS, pentest automatizado (`security-tests/pentest.mjs --safe`), `npm audit` (`0` vulnerabilidades) y backups nocturnos con restauración verificada en Postgres 18.
