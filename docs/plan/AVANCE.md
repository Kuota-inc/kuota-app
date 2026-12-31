# AVANCE — Construcción autónoma Kuota

Registro cronológico (entradas nuevas arriba).

## [2026-12-31] Fase 1 · Contratos C1–C5 (`stream/1-contratos`)
- Hecho: Definidos los 5 contratos canónicos (`C1` riel de pagos `ST-01..ST-07`, `C2` crédito aKuotas! reutilizando `effectiveAnnualRatePct` + tope BCRP, `C3` identidad/niveles/roles/RLS/OTP, `C4` eventos y analítica, `C5` `FakePaymentGateway` y `FakeCreditScoring` deterministas sin red) en paridad Rust (`kuota-core`, `#![forbid(unsafe_code)]`, compatible `wasm32`) y TypeScript (`backend/src/contracts/`). Actualizados `GAP-MAP.md` (cierres parciales de PR #72 `S0-sec` y PR #73 `S0-sec2`) y creado `PROPIEDAD-DE-ARCHIVOS.md`. Sin cambios de UI, lógica existente ni migraciones (`0070`–`0159` libres, `0160` congelada).
- Archivos: `docs/plan/{CONTRATOS,PROPIEDAD-DE-ARCHIVOS,GAP-MAP,AVANCE}.md`, `kuota-rs/crates/kuota-core/Cargo.toml`, `kuota-rs/crates/kuota-core/src/lib.rs`, `kuota-rs/crates/kuota-core/src/contracts/{mod,payments,credit,identity,events,fakes}.rs`, `backend/src/contracts/{index,payments,credit,identity,events,fakes}.ts`, `backend/test/contracts.test.ts`.
- Tests:
  - Antes de la corrección wire/idempotencia: `npm run check` PASS (`259/259` tests, `oxlint` `0/0`), `cargo test --manifest-path kuota-rs/Cargo.toml -j 1` PASS (`50/50`).
  - Tras las 8 correcciones del verificador: `cargo test -p kuota-core -j 1` PASS (`28/28`, incluye `wire_parity_tests`), `cargo check -p kuota-web --target wasm32-unknown-unknown --release -j 1` PASS (`0.50 s` / `13.95 s`), `npm --prefix backend run typecheck` PASS, `contracts.test.ts` PASS (`5/5`).
- Verificador: **APRUEBA** — 0 bloqueantes (rechazó 1er corte por 6 divergencias `serde` vs TS y 2 bugs de idempotencia en `FakePaymentGateway`; re-auditoría tras correcciones aprobó con 0 bloqueantes, `CRLF=0`, `Cargo.lock` intacto, 0 secretos).
- Pendiente: Merge humano del PR `[F1] Contratos C1–C5` y luego **Fase 2** (ola 1 de streams S1–S10 respetando `PROPIEDAD-DE-ARCHIVOS.md`).
- Bloqueos nuevos: ninguno. Quedan explícitos como `PENDIENTE DE DECISIÓN`: alcance de **S9 (Bsale)**, modelo de proveedores de **S4 (`JUZ-86`)**, `JUZ-22/24/25/26/27/129`, `B-05` (pestañas demo Leptos) y divergencia preexistente de `PLANS` (`79/129` en Rust vs `80/120` en Express).

## [2026-12-31] S0-sec2 · Toma de cuentas, OTP, migrador y cobros honestos (G-02 / G-11 / G-14 / G-20, parcial)
- Hecho (rama `stream/0-sec2-rust-hardening`):
  - **Tomas de cuenta cerradas (P0, sin autenticación):**
    - `POST /onboarding/sessions/{id}/complete` sobrescribía cualquier comercio existente si se mandaba su celular, ponía el PIN `847295` y devolvía tokens de sesión. Ahora:
      - responde `409 MERCHANT_EXISTS` si el celular ya tiene comercio;
      - exige celular (antes caía a `999000111`);
      - crea el comercio con un PIN aleatorio que nadie conoce hasta `security-pin`.
    - `POST /onboarding/sessions/{id}/security-pin` aceptaba `X-Merchant-Id` o caía a `mer_gamarra_01`, así que cambiaba el PIN de cualquier comercio y devolvía tokens. Ahora:
      - el comercio sale solo de la sesión de onboarding completada (si no existe, `404`);
      - el PIN se fija una sola vez (`409 PIN_ALREADY_SET`).
    - `POST /buyer/register`:
      - exige PIN (antes `847295` por defecto);
      - rechaza celulares duplicados (`409 BUYER_EXISTS`).
  - **Celular verificado en producción:** `auth/register`, `buyer/register` y onboarding `complete` exigen un OTP verificado para ese celular en los últimos 30 min (`403 PHONE_NOT_VERIFIED`).
  - **OTP (B-04 / G-11, paridad parcial en memoria):**
    - vence a los 10 min;
    - máximo 5 intentos por código;
    - espera de 60 s entre envíos y máximo 5 envíos por celular y hora;
    - comparación en tiempo constante;
    - códigos de recuperación de PIN con propósito propio, de un solo uso, y la recuperación cierra las sesiones previas;
    - `ACCOUNT_NOT_FOUND` si el celular no tiene cuenta.
  - **G-14 · migrador Rust:** cada migración corre en una sola consulta junto con su registro en `schema_migrations` (transacción implícita: todo o nada), bajo `pg_advisory_xact_lock`.
  - **G-02 · cobros:**
    - `payment-links/bulk` e `issue` respetan `sandbox_blocked`;
    - `sync-360pay` ya no afirma `synced: true` sin 360 Pay real;
    - `refund` y `dispute` exigen sesión y responden `501` en vez de inventar un reembolso `APPROVED`.
  - **G-20 parcial:** el webhook de WhatsApp ya no reparte mensajes de números sin dueño al comercio demo en producción.
- Archivos:
  - `kuota-rs/crates/kuota-server/src/db.rs`
  - `kuota-rs/crates/kuota-server/src/routes/{auth,compat_auth,compat_v3_pos_agent_buyer,whatsapp}.rs`
  - `kuota-rs/crates/kuota-server/tests/api_e2e.rs`
  - `docs/plan/AVANCE.md`
- Tests: `cargo test --manifest-path kuota-rs/Cargo.toml -j 1` → 41/41 (nuevo `s0_sec2_account_takeover_and_otp_rules`, más casos de producción en el test de Modo Lanzamiento).
- Verificador: CI de GitHub, luego smoke en producción tras el redeploy.
- Pendiente:
  - El OTP sigue en memoria de un solo proceso (Railway con 1 réplica): su persistencia en `otp_send_log` va con C3/S6.
  - CORS `Any` y CSP `unsafe-inline` (G-20) requieren lista de orígenes acordada con la app Capacitor y los portales.
  - `verify_integrity` sin Play Integrity en servidor.
  - Rutas `buyer_simple_ok` que no persisten.
- Bloqueos nuevos: ninguno.

## [2026-12-31] S0-sec · Endurecimiento de seguridad Rust (G-09 / G-10, parcial)
- Hecho (rama `stream/0-sec-rust-hardening`):
  - Studio, Growth, Contenido, Office, CX y Archify quedan detrás del middleware `security::admin_gate`, que pide `X-Admin-Token` o `Authorization: Bearer <KUOTA_ADMIN_TOKEN>`.
    - Los módulos apagados siguen en `503 FEATURE_OFF`.
    - Los webhooks `cx/livekit/webhook` y `cx/sip/event` quedan fuera del gate.
  - `GET /public/complaints` (datos personales) exige token de administración. El `POST` sigue público.
  - `contacts/lookup`, `agent/conversations/{id}` y `boletas/{id}/pdf` exigen sesión de comercio.
    - La conversación ahora filtra por `merchant_id`; antes devolvía las de todos los comercios.
    - La boleta solo se devuelve si pertenece al comercio, con HTML escapado. Esto cierra el XSS reflejado.
  - `biometric_stub_ok` responde `503 BIOMETRIC_NOT_AVAILABLE` en producción, así que ya no emite `biometricToken` falsos y la app usa el PIN.
  - `/dev/settle-pending` y `/agent/simulate-inbound` responden `404` en producción.
- Archivos:
  - `kuota-rs/crates/kuota-server/src/security.rs`
  - `kuota-rs/crates/kuota-server/src/routes/{mod,compat_auth,compat_merchant_v2,compat_v3_pos_agent_buyer,landing}.rs`
  - `kuota-rs/crates/kuota-server/tests/api_e2e.rs`
  - `docs/plan/{AVANCE,BLOQUEOS}.md`
- Tests:
  - `cargo test --manifest-path kuota-rs/Cargo.toml -j 1`.
  - Las e2e nuevas cubren:
    - `401` sin token o con token incorrecto en las 12 rutas internas;
    - boleta: `401` sin sesión, `404` sin reflejo para un id con `<script>`, `200` para una boleta propia;
    - contactos y conversación: `401` sin sesión;
    - en producción: biometría `503` y simuladores `404`.
- Verificador: CI de GitHub (Kuota CI + Kuota Rust CI), luego smoke en producción tras el redeploy en Railway.
- Pendiente de G-09/G-10 (no entra en esta rama):
  - `verify_integrity` sigue confiando en `body.rooted` (requiere verificar Play Integrity en servidor).
  - Los webhooks CX no tienen firma (módulo apagado en producción).
  - `agent_takeover_or_msg` y varias rutas `buyer_simple_ok` responden éxito sin persistir.
  - Studio usa `default_merchant_id()` (portal demo, ahora solo para administración).
  - G-11, G-12, G-14, G-20 y G-02 se abordan en las olas S1..S10.
- Bloqueos nuevos: ninguno. Las pestañas demo Leptos de `kuota-web` (Studio/Office/Growth/Contenido) ya no muestran datos sin token de administración; se registra en `BLOQUEOS.md` como B-05.

## [2026-12-31] Fase 0 · Inventario completo y GAP-MAP
- Hecho: Inventario solo lectura sobre `stream/0-fase0-inventario` (`998313e`). Generados los 5 artefactos de Fase 0 (`CATALOGO-ENDPOINTS.md`, `ESQUEMA-Y-MIGRACIONES.md`, `PANTALLAS-Y-FLUJOS.md`, `DEUDA-TECNICA.md`, `BACKLOG-CLASIFICADO.csv`) y consolidado `GAP-MAP.md` (27 huecos de código, 8 de diseño/UX, 10 bloqueados por legal/negocio/credenciales).
- Archivos: `docs/plan/CATALOGO-ENDPOINTS.md`, `docs/plan/ESQUEMA-Y-MIGRACIONES.md`, `docs/plan/PANTALLAS-Y-FLUJOS.md`, `docs/plan/DEUDA-TECNICA.md`, `docs/plan/BACKLOG-CLASIFICADO.csv`, `docs/plan/GAP-MAP.md`, `docs/plan/AVANCE.md` (sin cambios de código ni `BLOQUEOS.md`).
- Tests:
  - `npm run check` → **PASS** (`tsc --noEmit` backend OK, `254/254` tests backend en `66` suites en `183.7 s`, `tsc -b` frontend OK, `oxlint --deny-warnings`: `0` warnings / `0` errores en `130` archivos).
  - `cargo test --manifest-path kuota-rs/Cargo.toml -j 1` → **PASS** (`40/40` tests: `kuota-android-jni`: 1, `kuota-core`: 18, `kuota-crypto`: 4, `kuota-face-worker`: 8, `kuota-server`: 9, `kuota-web`: 0; `3m 6s`, ejecutado secuencialmente tras `npm run check`).
  - `cargo check -p kuota-web --target wasm32-unknown-unknown --release` y `bash security-tests/run-local.sh` → pendientes para cierre de ola en Fase 2 (Fase 0 no modifica código).
- Verificador: N/A (Fase 0 documental; pendiente gate humano de revisión de `GAP-MAP.md`).
- Pendiente: Revisión humana de `GAP-MAP.md`, confirmación de alcance de S9 (no existen mocks de Bsale) y priorización de hallazgos P0 de seguridad Rust (`biometric_stub_ok`, `NOAUTH!` en `office`/`studio`/`growth`/`contenido`/`cx`/`archify`/`public/complaints`, `dev/settle-pending`, colisión de migración `0065`, XSS en `boletas/{id}/pdf`) antes de Fase 1 (C1–C5).
- Bloqueos nuevos: Ninguno externo nuevo; se confirman `B-01`..`B-04` y se documentan 10 bloqueos legal/negocio/credenciales en `GAP-MAP.md` (destacan `JUZ-127`, `JUZ-128`, `JUZ-129`, `JUZ-22/24/25/26/27`).

## [2026-12-31] Estado base (pre-Fase 0)
- Hecho: Verificación inicial sobre rama `stream/0-fase0-inventario` creada desde `main` (`998313e`, PR #70 mergeado). Submódulo preexistente `scrapers/scrap-sunat` sucio y sin stagear. `codebase-memory-mcp` desactualizado (`2026-12-12`), por lo que la Fase 0 se realizó leyendo fuentes exactas.
- Archivos: ninguno modificado.
- Tests: `npm run check` PASS (`254/254`), `cargo test --manifest-path kuota-rs/Cargo.toml -j 1` PASS (`40/40`).
- Verificador: N/A (línea base).
- Pendiente: Fase 0 completa.
- Bloqueos nuevos: ninguno (preexistentes `B-01` a `B-04` en `docs/plan/BLOQUEOS.md`).
