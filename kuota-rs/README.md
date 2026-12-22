# Kuota Full-Stack Rust (`kuota-rs`)

Reescritura completa **full-stack en Rust** (`#![forbid(unsafe_code)]`, edición 2024) de la plataforma **Kuota Perú v5.23.0** — construida en paralelo a `backend/` (Node.js) y `frontend/` (React) sin alterar producción.

## Arquitectura del Workspace

| Crate | Rol | Tecnología |
| --- | --- | --- |
| `crates/kuota-core` | Dominio compartido nativo + WASM: tarifas `1% + IGV` (mín. `S/ 4.50 + IGV`), validador antifraude Yape/Plin/Bancos, DNI/RUC mod-11/CCI, PIN, Guardrails Comprador Fase 1, **Kuota Lens GS1 Mod-10**, y **Motor de Conciliación Bancaria** | Pure Rust (`no_std`-friendly, compiles to `wasm32`) |
| `crates/kuota-crypto` | Primitivas criptográficas **100 % interoperables byte a byte** con `backend/src/security/crypto.ts`: AES-256-GCM (`v1:iv:tag:ct`), `scrypt$16384$8$1` sobre `HMAC-SHA256`, `canonical_json`, `safe_equal` y `AuditChain` HMAC-SHA256 | `aes-gcm`, `scrypt`, `hmac`, `sha2`, `subtle` |
| `crates/kuota-server` | Servidor HTTP de alto rendimiento (10K+ SSE `tokio::sync::broadcast`, `ETag`/`304`, Auth dual, KuotaPay 360 Pay, Tienda SSR `/t/:slug`, MCP `/mcp` + `/.well-known/ucp`, **SQLx sobre las 64 migraciones PostgreSQL**, **KYC Decolecta RENIEC/SUNAT + Didit v3**, **WhatsApp Cloud API v21 + Rocki IA**, **Kuota Lens GS1 + Gemini Vision**, **Conciliación Bancaria CSV + SHA-256**) | Axum 0.8, Tokio, SQLx 0.8 (rustls), Reqwest (rustls), Tower-HTTP |
| `crates/kuota-web` | Aplicación WebAssembly SPA siguiendo al detalle `docs/DESIGN.md` (`#E6EDFD`, `#FFFEFF`, `#AFC5F6`, `#1A3BB0`, `#0B2545`, `Plus Jakarta Sans` + `Inter`) con vistas completas para Comercio (Validador, KuotaPay, **Conciliación**, Catálogo, **Lens IA & KYC**, **WhatsApp IA**, SUNAT/MCP) y Comprador (Hard-Gate de límites, Red de Comercios, Órdenes 360 Pay) | Leptos 0.8 CSR + `wasm-bindgen 0.2.130` |

## Inicio Rápido Local (cero configuración)

```powershell
# 1. Compilar el frontend Leptos a WebAssembly
cd kuota-rs
.\build-web.ps1

# 2. Ejecutar suite completa de pruebas (unitarias, interop Node↔Rust, migraciones y E2E Fase 1 + Fase 2)
cargo test -p kuota-core -p kuota-crypto -p kuota-server

# 3. Compilar e iniciar el servidor nativo (sirve API + MCP + SSR + SPA WASM en http://127.0.0.1:8080)
cargo run -p kuota-server --release
```

### Cuentas Demo Pre-cargadas (PIN `847295`)
- **Soy comercio:** `999111222` (*Moda Gamarra Studio*, `/t/moda-gamarra`, Plan PRO) o `999333444` (*Café & Tostaduría Barranco*, `/t/cafe-barranco`).
- **Quiero comprar:** `999888777` (*Ana Torres* — inicia sin límites para probar el bloqueo duro Fase 1).

## Docker & PostgreSQL (64 migraciones de Kuota)

```powershell
cd kuota-rs
docker compose up --build
```

- Monta `../backend/migrations` en PostgreSQL 16 y en `/app/migrations` para sincronizar `public.schema_migrations` vía SQLx al arrancar.
- Si `DATABASE_URL` no está definido, opera automáticamente en modo `IN_MEMORY_SANDBOX` listo para desarrollo y CI.

## Variables de Entorno Fase 2 (Opcionales — activan integraciones reales sin tocar código)

| Variable | Integración |
| --- | --- |
| `DATABASE_URL` / `KUOTA_MIGRATIONS_DIR` | Pool SQLx PostgreSQL (20 conexiones) + 64 migraciones SQL |
| `KUOTA_RENIEC_API_TOKEN` / `KUOTA_RENIEC_PROVIDER` | Decolecta RENIEC DNI + SUNAT RUC (caché L1 memoria + L2 PG 30 días) |
| `DIDIT_API_KEY` / `DIDIT_WORKFLOW_ID` / `DIDIT_WEBHOOK_SECRET` / `DIDIT_CALLBACK_URL` | KYC Biométrico Didit v3 con `X-Signature-V2`, anti-suplantación `DNI_MISMATCH` y guarda P0-09 |
| `WHATSAPP_VERIFY_TOKEN` / `WHATSAPP_APP_SECRET` / `WHATSAPP_PHONE_NUMBER_ID` / `WHATSAPP_ACCESS_TOKEN` | Meta WhatsApp Business Cloud API v21.0 + Agente Rocki IA |
| `GEMINI_API_KEY` | Kuota Lens IA (Gemini 2.5 Flash Vision + GS1 GTIN Perú 775) |
| `KUOTA_360PAY_API_KEY` / `KUOTA_SANDBOX=0` | KuotaPay 360 Pay Producción |
