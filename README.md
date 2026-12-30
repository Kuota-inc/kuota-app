# Kuota v5.25.0 · Terminal de Ventas, Backend 100 % Rust, Kuota Studio y Agentic Commerce (Perú)

**Kuota** es la plataforma operativa y de cobros para comercios y mypes en Perú. Combina una **app móvil Android (`pe.kuota.app`, `v5.25.0` · `versionCode 51`)** con interfaz pulida `DESIGN.md` y motor nativo **Rust JNI** (`libkuota_android_jni.so`, 3 ABIs), un **backend 100 % Rust** (`kuota-rs`, Axum 0.8 + Tokio + SQLx) en producción sobre **Railway + PostgreSQL 18** (`69` migraciones), paridad Express 5 en **Vercel Fluid Compute** (`68` migraciones), **Kuota Studio** en PC y **Agentic Commerce Fase 1 ON** (protocolos **UCP**, **MCP OAuth 2.1** y **AP2** sobre órdenes **360 Pay**).

> **Versión actual:** **Kuota v5.25.0 (`versionCode 51`)** · Backend 100 % Rust en Railway ([`https://kuota-app-production.up.railway.app`](https://kuota-app-production.up.railway.app/api/v1/health/deep)) + paridad Express/Studio en Vercel Fluid Compute ([`https://kuota-studio.vercel.app`](https://kuota-studio.vercel.app/api/v1/health)) + PostgreSQL Dual-Pool + Upstash Redis.
> **Entorno de pagos y crédito:** los cobros con tarjeta **360 Pay** operan en sandbox (`KUOTA_SANDBOX=1`) y **no mueven dinero real** hasta constituir KUOTA S.A.C. y activar las credenciales productivas de 360 Pay. El módulo **`aKuotas!`** permanece en **pre-lanzamiento / Fase 2** (no presta dinero real hasta Registro UIF Res. SBS 650-2024, SPLAFT y Hoja Resumen TCEA). Ver [docs/DESPLIEGUE.md](docs/DESPLIEGUE.md#antes-de-mover-dinero-real) y [docs/CUMPLIMIENTO-REGULATORIO.md](docs/CUMPLIMIENTO-REGULATORIO.md).

- **APK y AAB Android firmados (`v5.25.0` · `versionCode 51`):** [GitHub Releases](https://github.com/Kuota-inc/kuota-app/releases/tag/v5.25.0) · [releases/README.md](releases/README.md)
- **Backend 100 % Rust (Railway):** `https://kuota-app-production.up.railway.app/api/v1/health/deep` · [kuota-rs/README.md](kuota-rs/README.md)
- **Kuota Studio (PC) y Web App (`/app`):** `https://kuota-studio.vercel.app/studio` · `https://kuota-studio.vercel.app/app`
- **Sandbox interactivo embebible (`<iframe>`):** `https://kuota-studio.vercel.app/agentic/sandbox`
- **Landing comercial:** `https://kuota.pro` (espejo SSR 0-JS en `/landing`)
- **Feature Tracker (fuente única JSON para Sales CRM):** [features-tracker.json](features-tracker.json) · `https://kuota-contenido.vercel.app/#features`
- **Oficina Virtual & Consola Operativa:** `https://kuota-growth-office.vercel.app/` · `/api/v1/office/*` (`X-Admin-Token`)
- **Kuota CX (Soporte & Voz LiveKit):** `https://kuota-cx.vercel.app/` · `/api/v1/cx/*`
- **Portal Técnico & Seguridad Archify (protegido con PIN):** `https://auditoria-archify.vercel.app/`

---

## Planes KuotaPay

> **Promo Early Adopter (Diciembre 2026):** suscripción mensual **S/ 0** durante diciembre 2026 (`KUOTA_EARLY_ADOPTER_PROMO`), manteniendo tarifas transparentes por transacción con tarjeta.

| Plan | Suscripción mensual | Tope / alcance | Usuarios y cajas | Comisiones por transacción |
|---|---|---|---|---|
| **Freemium** | **S/ 0** (gratis) | Hasta **3 ventas/día** (`422 PLAN_DAILY_LIMIT` en servidor), boleta electrónica automática SUNAT | 1 usuario | Yape / Plin: **0 %** · Tarjeta 360 Pay: **1 % + IGV** (mín. S/ 4.50 + IGV) |
| **Basic** | **S/ 80 + IGV** *(S/ 0 en dic. 2026)* | Hasta **S/ 5,000** por cobro, Yape/Plin unificado, abono en **48 h hábiles** | 1 usuario | Yape / Plin: **0 %** · Tarjeta 360 Pay: **1 % + IGV** (mín. S/ 4.50 + IGV) |
| **Pro** | **S/ 120 + IGV** *(S/ 0 en dic. 2026)* | **Sin tope** por transacción, cobros masivos, **QRs únicos Multi-POS** por sucursal/caja (`pos_label`), abono en **48 h hábiles** | Hasta 5 usuarios | Yape / Plin: **0 %** · Tarjeta 360 Pay: **1 % + IGV** (mín. S/ 4.50 + IGV) |

---

## Capacidades principales (v5.25.0)

| Superficie | Qué incluye en v5.25.0 |
|---|---|
| **App Móvil Android (`pe.kuota.app`)** | Interfaz pulida `DESIGN.md` sobre motor nativo **Rust JNI** (`libkuota_android_jni.so`, 3 ABIs): Validador **Yape / Plin / Bancos** en segundo plano con audio v3 y widget, pantalla **Anotar gasto** (teclado 4×5 en céntimos, entrada mixta, categoría local < 300 ms, borrador 24 h), **Kuota Lens IA v2 GS1** (escáner de cámara al catálogo), Mostrador por voz, Venta rápida POS, cobro con tarjeta 360 Pay, Boletas SUNAT multi-tenant, Cierre de caja, Fiado, Red de Comercios y perfil Comprador. |
| **Backend 100 % Rust (`kuota-rs`)** | Workspace de **6 crates** (`kuota-core`, `kuota-crypto`, `kuota-server`, `kuota-web`, `kuota-android-jni`, `kuota-face-worker`) en producción en Railway con `#![forbid(unsafe_code)]` (excepto FFI JNI), `69` migraciones PostgreSQL 18, SSE 10K+, `ETag/304`, KYC Didit v3 + Decolecta RENIEC/SUNAT, Rocki Voice AI + LiveKit JWT HS256 y consola Office con `X-Admin-Token`. |
| **Kuota Studio & Agentic Commerce** | ERP web PC con Modo Simplificado, Web App `/app`, Storefront público (`/t/:slug`), manifiesto **UCP** (`/.well-known/ucp`), servidor **MCP OAuth 2.1** (`/mcp`), mandatos **AP2** 100 % sobre órdenes 360 Pay (Modo A cero custodia) con hard-gate de límites PIN e idempotencia 5 min, y Sandbox embebible `/agentic/sandbox`. |
| **KYC Biométrico & Cumplimiento Perú** | Verificación oficial **Decolecta RENIEC/SUNAT** (caché 30 días), **Didit KYC v3** con App Links (`/kyc/callback`), microservicio privado **`kuota-face-worker` 100 % Rust** (`YuNet` + `Umeyama` + `AuraFace-v1/SFace` sin persistencia biométrica), consentimiento explícito **Ley 29733**, Libro de Reclamaciones Virtual INDECOPI y expedientes ANPD RNPDP. |
| **Seguridad Bancaria (OWASP 100/100)** | PIN de 6 dígitos (`scrypt` + pepper + `timingSafeEqual`), sesión mono-dispositivo, biometría Android Keystore, Play Integrity, HSTS preload, SSL pinning, webhooks HMAC-SHA256 anti-replay, bitácora **WORM** encadenada, `X-Admin-Token` incondicional en Office y **0 vulnerabilidades** en `npm audit`. |

---

## Mapa del repositorio

```text
kuota-rs/                Workspace 100 % Rust (6 crates: core, crypto, server, web, android-jni, face-worker) + 69 migraciones SQLx
backend/                 API REST Express 5 + TypeScript (paridad Vercel Fluid Compute), 68 migraciones SQL, Kuota Studio y UCP/MCP/Sandbox
frontend/                App Android/Web (React 19 + Vite + Capacitor 8) + plugins Kotlin + JNI Rust (libkuota_android_jni.so)
calling-web/             Consola omnicanal Kuota CX (LiveKit SIP + wallboard + Focus Mode) desplegada en kuota-cx.vercel.app
tiktok-automation/       CRM de contenidos (kuota-contenido.vercel.app), Oficina Pixel GBA (kuota-growth-office.vercel.app) y pipeline Growth
mobile-agent-testers/    Suite QA multi-dispositivo con personas IA para validación visual y funcional
docs/                    Arquitectura, Agentic Commerce, DESIGN.md, despliegue, seguridad, expedientes ANPD/INDECOPI y portal Archify
features-tracker.json    Fuente única de verdad de funcionalidades (v5.25.0) para Sales CRM y kuota-contenido.vercel.app/#features
security-tests/          Batería automatizada de pentest al backend y auditoría del APK
releases/                Referencia, SHA-256 y política de distribución de APK/AAB firmados vía GitHub Releases
.github/                 CI (Node/PGlite/Postgres 18 + Kuota Rust CI + Android/iOS + backups + npm audit) y Dependabot
```

---

## Desarrollo local

Requisitos: **Rust stable** (edición 2024), **Node 22+** (CI en Node 24). Para compilar el APK/AAB: **JDK 21**, **Android SDK** y **Android NDK** (para `.so` JNI).

```bash
git clone --recurse-submodules https://github.com/Kuota-inc/kuota-app.git
cd kuota-app
npm run install:all
```

### Backend Rust (`kuota-rs/`, producción Railway)

```bash
cd kuota-rs
cargo test -p kuota-core -p kuota-crypto -p kuota-android-jni -p kuota-face-worker -p kuota-server
cargo run -p kuota-server --release
```

### Backend Express (`http://localhost:3001/api/v1`, paridad Vercel)
Sin configuración externa levanta PostgreSQL embebido (**PGlite**), aplica las `68` migraciones SQL, genera secretos locales en `backend/.dev-secrets.json` (no versionado) y siembra la cuenta demo:

```bash
npm run dev:backend
```

### Frontend (`http://localhost:5173`)

```bash
npm run dev:frontend
```

### Pruebas y verificación

```bash
npm run check                                   # tipos + 234 pruebas backend Express + tipos, lint y pruebas frontend
npm --prefix backend run build                  # compilación TypeScript del backend
npm --prefix frontend test                      # pruebas unitarias frontend (incl. expenseCapture.test.ts)
cargo test --manifest-path kuota-rs/Cargo.toml  # pruebas Rust (core, crypto, JNI, face-worker, server E2E)
```

### Compilar APK / AAB Android firmado (`v5.25.0`)

```bash
cd frontend
npm run apk:release     # requiere frontend/android/keystore.properties y frontend/.env.android
```

Guía completa de despliegue (Railway Rust, Vercel Fluid Compute, `kuota-face-worker` y Play Store AAB) en [docs/DESPLIEGUE.md](docs/DESPLIEGUE.md).

---

## Convenciones clave

- **Dinero:** siempre en céntimos enteros (`amount_cents`), moneda `PEN`, comisiones con redondeo hacia arriba (`Math.ceil` / entero Rust). Fechas en ISO 8601 UTC mostradas en `America/Lima`.
- **Política Rust-First + UI original intacta:** backend, criptografía y motor nativo Android viven en `kuota-rs/`; la interfaz pulida original (`frontend/src/`, `docs/DESIGN.md`) se conserva intacta.
- **Cero datos inventados en producción:** las vistas reales nunca muestran cifras o identidades ficticias; las simulaciones viven explícitamente en `/agentic/sandbox`.
- **Contratos de error en español:** `{ error: { code, message } }`.
- **Secretos:** nunca en el repositorio. Variables de referencia en `backend/.env.example` y `frontend/.env.example`.

## Documentación

- [kuota-rs/README.md](kuota-rs/README.md) — Workspace 100 % Rust (6 crates, JNI Android y `kuota-face-worker`)
- [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md) — Arquitectura general del ecosistema Kuota v5.25.0
- [docs/ARQUITECTURA_AGENTIC_COMMERCE.md](docs/ARQUITECTURA_AGENTIC_COMMERCE.md) — Protocolos UCP, MCP OAuth 2.1 y AP2 + sandbox
- [docs/DESPLIEGUE.md](docs/DESPLIEGUE.md) — Despliegue en Railway (Rust), Vercel, `kuota-face-worker` y APK/AAB Play Store
- [docs/KYC_FACE_WORKER_CALIBRACION_Y_DESPLIEGUE.md](docs/KYC_FACE_WORKER_CALIBRACION_Y_DESPLIEGUE.md) — Calibración FAR/FRR y despliegue del worker facial en Rust
- [docs/CUMPLIMIENTO-REGULATORIO.md](docs/CUMPLIMIENTO-REGULATORIO.md) · [docs/ANPD_RNPDP_EXPEDIENTE_KUOTA.md](docs/ANPD_RNPDP_EXPEDIENTE_KUOTA.md) · [docs/INDECOPI_SOP_LIBRO_RECLAMACIONES.md](docs/INDECOPI_SOP_LIBRO_RECLAMACIONES.md)
- [docs/README.md](docs/README.md) · [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [CHANGELOG.md](CHANGELOG.md)

## Licencia

Todos los derechos reservados (ver [LICENSE](LICENSE)). El código y la marca corresponden al proyecto **Kuota** (sociedad S.A.C. en proceso de constitución en Perú; cesión formal de IP en curso). `scrapers/scrap-sunat` es un submódulo de terceros bajo licencia MIT.
