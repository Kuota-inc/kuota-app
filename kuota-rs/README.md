# Kuota — Ecosistema 100 % Full-Stack Rust (`kuota-rs`)

Monorepo unificado en **Rust** (edición 2024) que cubre todo el ecosistema **Kuota Perú v5.25.0** bajo la política permanente [`.agents/rules/rust-only.md`](../.agents/rules/rust-only.md): **Kuota App** (Web + Android), **Kuota Studio**, **Kuota Office**, **Kuota Growth**, **Kuota Landing** (`kuota.pro`, 0 JS), **Kuota Contenido**, **Kuota CX** (Rocki Voice IA + LiveKit VoIP), **Kuota Arch (Archify)** y el microservicio privado **`kuota-face-worker`** — con persistencia durable en **PostgreSQL 18** (`69` migraciones SQLx) y motor nativo **Android JNI (`.so`) + APK firmado**.

## Arquitectura del Workspace (6 crates)

| Crate | Rol | Seguridad / Target |
| --- | --- | --- |
| `crates/kuota-core` | Dominio compartido nativo + WASM + Android JNI: tarifas `1% + IGV` (mín. `S/ 4.50 + IGV`), validador antifraude Yape/Plin/Bancos, DNI/RUC mod-11/CCI, PIN, Guardrails Comprador Fase 1, **Kuota Lens GS1 Mod-10**, **Conciliación Bancaria** y DTOs de las 7+ superficies (`Studio`, `Growth`, `Office`, `CX Voice`, `Archify`) | `#![forbid(unsafe_code)]` · Native + `wasm32` + Android ARM64/ARMv7/x86_64 |
| `crates/kuota-crypto` | Primitivas criptográficas **100 % interoperables byte a byte** con Node.js `crypto.ts`: AES-256-GCM (`v1:iv:tag:ct`), `scrypt$16384$8$1` sobre `HMAC-SHA256`, `canonical_json`, `safe_equal` y `AuditChain` HMAC-SHA256 | `#![forbid(unsafe_code)]` · Native + Android JNI |
| `crates/kuota-server` | Servidor Axum 0.8 + Tokio + SQLx (`69` migraciones en `migrations/`, incluyendo `public.kuota_rust_documents` JSONB, `public.legal_consents` biométrico y `public.kyc_face_evaluations` con purga automática a 180 d) sirviendo **todas las superficies**: **Kuota App** (`/api/v1/*`, SSE 10K+, `ETag/304`, MCP `/mcp`, SSR `/t/:slug`, KYC Didit/Decolecta, WhatsApp Cloud API/Rocki IA, Kuota Lens GS1/Gemini, Conciliación CSV), **Kuota Studio** (`/api/v1/studio/*`), **Kuota Office** (`/api/v1/office/*` — Comercios, KYC con `X-Admin-Token`, telemetría facial sin PII, Libro de Reclamaciones), **Kuota Growth** (`/api/v1/growth/*` — Campañas, Referidos, CRM Leads), **Kuota Landing** (`/landing`, `/landing/payments`, `/landing/rocki`, `/landing/agentic`, `/landing/comprar-con-ia`, `/landing/libro-de-reclamaciones`, `/landing/privacidad`, `/landing/terminos` — 100 % SSR sin JS), **Kuota Contenido** (`/api/v1/contenido/*`), **Kuota CX** (`/api/v1/cx/*` — Rocki Voice AI en Rust con guardrails anti-prompt-injection y DNC + LiveKit JWT HS256 + SIP/webhooks) y **Kuota Arch / Archify** (`/api/v1/archify/*` — escáner real HTTPS OWASP con protección SSRF + export `.md`) | `#![forbid(unsafe_code)]` · Linux / Windows / Docker / Railway |
| `crates/kuota-web` | Aplicación SPA en **Leptos 0.8 + WebAssembly** (`DESIGN.md`) con switcher integrado de **7 suites** (`Kuota App`, `Studio`, `Office`, `Growth`, `Contenido`, `CX Voice`, `Archify` + `Landing kuota.pro ↗`) y soporte `<meta name="kuota-api-base">` para ejecutarse en navegador o embebida en el APK Android | `#![forbid(unsafe_code)]` · `wasm-bindgen` |
| `crates/kuota-android-jni` | Librería nativa compartida `libkuota_android_jni.so` (`cdylib`) expuesta vía `KuotaRustBridge.kt` y `KuotaRustPlugin.kt` en `pe.kuota.app` con **12 entrypoints nativos**: motor, validador Yape/Plin, GS1 GTIN, tarifas, vouchers, RUC, DNI, CCI, PIN, AES-256-GCM cifrado/descifrado y HMAC-SHA256 | FFI JNI mínimo aislado sobre `kuota-core` + `kuota-crypto` seguros |
| `crates/kuota-face-worker` | Microservicio privado aislado (Opción B detrás de `KUOTA_LOCAL_FACE_MATCH_MODE=OFF\|SHADOW\|PREFILTER`): detector **YuNet** (MIT) + alineamiento **Umeyama 5-point** + **AuraFace-v1 / SFace** (Apache 2.0) vía `ort` (`load-dynamic`), HMAC-SHA256 inter-servicio, CLI `eval_far_frr` con IC 95 % Wilson y cero persistencia biométrica (Ley 29733) | `#![forbid(unsafe_code)]` · Contenedor privado Railway / Docker |

## Comandos rápidos

```powershell
# 1. Pruebas completas (unitarias, interop Node↔Rust, JNI+Crypto, Face Worker + CLI FAR/FRR, migraciones y E2E)
cd kuota-rs
cargo test -p kuota-core -p kuota-crypto -p kuota-android-jni -p kuota-face-worker -p kuota-server

# 2. Compilar SPA WebAssembly (Leptos 0.8)
.\build-web.ps1

# 3. Compilar librerías nativas Android JNI (.so) + APK Release firmado con WASM embebido
.\build-android-rust-apk.ps1 -ApiBaseUrl "https://kuota-app-production.up.railway.app"

# 4. Levantar servidor local o con PostgreSQL 16 + Redis en Docker
cargo run -p kuota-server --release
docker compose up --build
```

## Producción en vivo
- **Servicio Railway (Rust `v5.25.0` + Railway PostgreSQL 18 `iad` · 69 migraciones SQLx + persistencia durable + Didit KYC + LiveKit VoIP; microservicio opcional privado `Dockerfile.kuota-face-worker`):** `https://kuota-app-production.up.railway.app`
  - Separación bancaria de roles BD: `MIGRATE_DATABASE_URL` (DDL no-bloqueante en segundo plano) + `DATABASE_URL` (pool runtime `kuota_core_rw` de mínimo privilegio con permisos `SELECT/INSERT/UPDATE/DELETE` en `public.kuota_rust_documents`).
  - App SPA WASM (7 suites): `/`
  - Landing SSR 0-JS: `/landing`, `/landing/payments`, `/landing/rocki`, `/landing/agentic`, `/landing/comprar-con-ia`, `/landing/libro-de-reclamaciones`
  - APIs del ecosistema: `/api/v1/studio/overview`, `/api/v1/office/merchants`, `/api/v1/growth/overview`, `/api/v1/contenido/items`, `/api/v1/cx/overview`, `/api/v1/cx/voice/turn`, `/api/v1/archify/audits`, `/api/v1/archify/scan-url`
  - Tienda SSR: `/t/moda-gamarra` · MCP: `POST /mcp` · UCP: `/.well-known/ucp` · Salud: `/api/v1/health/deep` · Readiness: `/api/v1/office/golive-readiness`
- **APK y AAB Android firmados (`v5.25.0` · `versionCode 51`):** `Kuota-v5.25.0.apk` (`9.31 MB`) y `Kuota-v5.25.0.aab` (`7.24 MB`) publicados en [GitHub Release `v5.25.0`](https://github.com/Kuota-inc/kuota-app/releases/tag/v5.25.0) con `libkuota_android_jni.so` (`arm64-v8a`/`armeabi-v7a`/`x86_64`) + `KuotaRustPlugin.kt` y la interfaz pulida original `DESIGN.md` conectada al backend 100 % Rust en Railway.
  - *Nota técnica transparente sobre Android:* el sistema operativo Android (ART) exige un cascarón Kotlin mínimo para hooks del SO (`MainActivity`, `KuotaNotificationService`, biometría, Play Integrity y los puentes `KuotaRustBridge.kt` / `KuotaRustPlugin.kt`). Toda la lógica de servidor, validaciones críticas, criptografía y motor JNI corren en Rust, manteniendo intacta la UI original de Kuota App.
- **CI automático en GitHub Actions:** `.github/workflows/kuota-rust-ci.yml` valida en cada PR/push todos los tests nativos, JNI, E2E y compilación `wasm32-unknown-unknown`.
