# BLOQUEOS

Bloqueos que no son de código. Formato: qué se necesita, por qué bloquea, qué se puede hacer mientras tanto y qué archivos quedan a medias.

---

## B-01 · `KUOTA_SANDBOX=1` en producción deja la app en modo degradado

- **Fecha:** 2026-12-31
- **Origen:** rama `stream/0-launch-mode` (Modo Lanzamiento, Frente 1).
- **Qué se necesita:** decisión del dueño + contrato y credenciales productivas de 360 Pay (S.A.C. constituida). Hasta entonces no existe una pasarela real con la que `payments_live` pueda ser `true`.
- **Por qué bloquea:** con el código de esta rama, si el backend corre con `NODE_ENV=production` y `KUOTA_SANDBOX=1`, arranca en modo degradado: `GET /api/v1/health/deep` devuelve `sandbox_blocked: true`, el simulador de 360 Pay deja de responder y `POST /api/v1/payment-links`, `/issue`, `/sync-360pay`, `/webhooks/360pay` y `/pay/*` responden `503 SANDBOX_BLOCKED_IN_PRODUCTION`. Es intencional: evita que cualquiera con el código de un link lo marque como pagado. El prompt maestro pide además que `KUOTA_SANDBOX` se quede en `1`; ambas reglas se cumplen juntas solo si se acepta que en producción no se crean cobros hasta tener 360 Pay real.
- **Decisión tomada (2026-12-31):** gana la regla de Modo Lanzamiento. No se cambia `KUOTA_SANDBOX` en Railway/Vercel y no se revierte el Frente 1.
- **Qué hacer antes de mergear la rama a `main`:**
  1. Confirmar qué valores tienen hoy `NODE_ENV` / `KUOTA_ENV` y `KUOTA_SANDBOX` en el servicio Rust de Railway y en Vercel (solo lectura, sin cambiarlos).
  2. Si producción tiene `KUOTA_SANDBOX=1`, aceptar explícitamente que al desplegar los cobros quedarán en `503` hasta conectar 360 Pay real.
  3. Para entornos de demo/QA, usar `NODE_ENV` distinto de `production` (el simulador sigue disponible ahí).
- **Mientras tanto se puede:** seguir con la Fase 0, contratos y streams del prompt maestro; todo corre fuera de producción, donde el simulador funciona igual que antes.
- **Archivos afectados:** `backend/src/security/config.ts`, `backend/src/routes/webhook.routes.ts`, `backend/src/routes/paymentLink.routes.ts`, `backend/src/routes/payPage.routes.ts`, `kuota-rs/crates/kuota-server/src/config.rs`, `kuota-rs/crates/kuota-server/src/routes/{payments,store,compat_v3_pos_agent_buyer,health}.rs`.

## B-02 · Rango de migraciones de Modo Lanzamiento

- **Fecha:** 2026-12-31
- **Nota:** la migración de Modo Lanzamiento se renumeró de `0070` a `0160_v5_26_launch_mode.sql` en ambas carpetas para no chocar con los rangos reservados del prompt maestro (`0070`–`0159`). No requiere acción del dueño; queda registrado para que el coordinador no reasigne `0160`. El siguiente rango libre para streams nuevos empieza en `0161`.
