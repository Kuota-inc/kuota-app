# Kuota — Ecosistema 100 % Full-Stack Rust (`kuota-rs`)

Monorepo unificado en **Rust** (edición 2024) que cubre todo el ecosistema **Kuota Perú v5.23.0** — API, Base de datos SQLx (64 migraciones PostgreSQL), WebAssembly SPA (Leptos 0.8), Landing SSR (`kuota.pro`), Office/Growth, Contenido, CX VoIP/LiveKit, Archify y motor nativo **Android JNI (`.so`) + APK firmado**.

## Arquitectura del Workspace (5 crates)

| Crate | Rol | Seguridad / Target |
| --- | --- | --- |
| `crates/kuota-core` | Dominio compartido nativo + WASM + Android JNI: tarifas `1% + IGV` (mín. `S/ 4.50 + IGV`), validador antifraude Yape/Plin/Bancos, DNI/RUC mod-11/CCI, PIN, Guardrails Comprador Fase 1, **Kuota Lens GS1 Mod-10**, **Conciliación Bancaria** y DTOs del ecosistema | `#![forbid(unsafe_code)]` · Native + `wasm32` + Android ARM64/ARMv7/x86_64 |
| `crates/kuota-crypto` | Primitivas criptográficas **100 % interoperables byte a byte** con Node.js `crypto.ts`: AES-256-GCM (`v1:iv:tag:ct`), `scrypt$16384$8$1` sobre `HMAC-SHA256`, `canonical_json`, `safe_equal` y `AuditChain` HMAC-SHA256 | `#![forbid(unsafe_code)]` |
| `crates/kuota-server` | Servidor Axum 0.8 + Tokio + SQLx (64 migraciones en `migrations/`) sirviendo **todas las superficies**: Kuota App (`/api/v1/*`, SSE 10K+, `ETag/304`, MCP `/mcp`, SSR `/t/:slug`, KYC Didit/Decolecta, WhatsApp Cloud API/Rocki IA, Kuota Lens GS1/Gemini, Conciliación CSV), **Landing `kuota.pro`** (`/landing`, `/landing/libro-de-reclamaciones`, `/landing/privacidad`, `/landing/terminos`), **Office/Growth CRM** (`/api/v1/office/*`), **Contenido IA** (`/api/v1/contenido/*`), **CX LiveKit JWT HS256** (`/api/v1/cx/*`) y **Archify Auditor** (`/api/v1/archify/*`) | `#![forbid(unsafe_code)]` · Linux / Windows / Docker / Railway |
| `crates/kuota-web` | Aplicación SPA en **Leptos 0.8 + WebAssembly** (`DESIGN.md`) con switcher integrado para **Kuota App**, **Office & Growth**, **Contenido**, **CX Voice** y **Archify**, más soporte `<meta name="kuota-api-base">` para ejecutarse tanto en web como embebida dentro del APK Android | `#![forbid(unsafe_code)]` · `wasm-bindgen 0.2.130` |
| `crates/kuota-android-jni` | Librería nativa compartida `libkuota_android_jni.so` (`cdylib`) consumida por `pe.kuota.app.KuotaRustBridge` en Android para ejecutar el Validador Yape/Plin, GS1 GTIN, RUC, Pricing y parser de vouchers en código máquina ARM64/ARMv7/x86_64 | FFI JNI mínimo sobre `kuota-core` seguro |

## Comandos rápidos

```powershell
# 1. Pruebas completas (27 tests en 10 suites: unitarias, interop Node↔Rust, JNI, migraciones y E2E de las 6 superficies)
cd kuota-rs
cargo test -p kuota-core -p kuota-crypto -p kuota-android-jni -p kuota-server

# 2. Compilar SPA WebAssembly (Leptos 0.8)
.\build-web.ps1

# 3. Compilar librerías nativas Android JNI (.so) + APK Release firmado con WASM embebido
.\build-android-rust-apk.ps1 -ApiBaseUrl "https://kuota-app-production.up.railway.app"

# 4. Levantar servidor local o con PostgreSQL 16 + Redis en Docker
cargo run -p kuota-server --release
docker compose up --build
```

## Producción en vivo
- **Servicio Railway (Rust + PostgreSQL 18 · 64/64 migraciones SQLx + Didit KYC + LiveKit VoIP):** `https://kuota-app-production.up.railway.app`
  - Separación bancaria de roles BD: `MIGRATE_DATABASE_URL` (DDL no-bloqueante en segundo plano) + `DATABASE_URL` (pool runtime de mínimo privilegio).
  - App SPA WASM: `/` (Comercio + Comprador + Office + Contenido + CX + Archify)
  - Landing SSR: `/landing` · Libro de Reclamaciones: `/landing/libro-de-reclamaciones`
  - Tienda SSR: `/t/moda-gamarra` · MCP: `POST /mcp` · UCP: `/.well-known/ucp` · Salud: `/api/v1/health/deep` · Readiness: `/api/v1/office/golive-readiness`
- **APK Android Rust firmado:** `releases/Kuota-Rust-v5.23.0.apk` (`7.55 MB`, con `libkuota_android_jni.so` para `arm64-v8a`, `armeabi-v7a`, `x86_64` + `kuota_web_bg.wasm`).
- **CI automático en GitHub Actions:** `.github/workflows/kuota-rust-ci.yml` valida en cada PR/push todos los tests nativos, JNI, E2E y compilación `wasm32-unknown-unknown`.
