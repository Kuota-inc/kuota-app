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

## B-03 · Estado real de producción (Railway, servicio `kuota-app`, leído el 2026-12-31)

- **Lectura (solo nombres de variables, sin valores):** el servicio Rust no define `NODE_ENV` ni `KUOTA_ENV`; sí define `KUOTA_SANDBOX` (y `/api/v1/health/deep` responde `sandbox: true`) y Railway inyecta `RAILWAY_ENVIRONMENT_NAME`. No existen `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN` ni `WHATSAPP_APP_SECRET`.
- **Hallazgo de seguridad (producción actual, antes de esta rama):** el `send_otp` de Rust nunca envía el código y lo devuelve como `dev_code` en la respuesta cuando WhatsApp no está configurado; `/auth/pin/recover/otp/start` usa la misma función, y `verify_otp` acepta `123456` mientras `sandbox` sea `true`. Con solo conocer el celular de un comercio se puede restablecer su PIN. El código OTP además salía del reloj (predecible).
- **Corrección en esta rama:** Rust detecta producción también por `RAILWAY_ENVIRONMENT_NAME=production`; en producción el OTP nunca expone `dev_code`, se envía por la plantilla AUTHENTICATION de Meta cuando hay credenciales, responde `502 OTP_DELIVERY_FAILED` si no hubo entrega, se genera con bytes aleatorios y el atajo `123456` queda solo fuera de producción.
- **Qué se necesita del dueño:** cargar en Railway `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN` y `WHATSAPP_APP_SECRET` con una plantilla `kuota_otp_auth` aprobada. Hasta entonces, al desplegar esta rama, **registro y recuperación de PIN por OTP responden 502 en producción**, y el webhook de WhatsApp responde 503 por falta de firma.
- **Otros efectos del despliegue:** cobros con link en `503` (B-01) y módulos `CREDIT`, `CX_VOICE`, `OFFICE`, `ARCHIFY`, `OPENPAY`, `OPENWA`, `TIKTOK`, `FACE_MATCH` en `503 FEATURE_OFF` salvo que se activen con `KUOTA_FEATURE_*=1` en Railway.

## B-04 · Paridad Rust de los frentes 2, 3 y 4

- **Fecha:** 2026-12-31
- **Qué falta:** `identity_level` en límites de cobro y crédito, topes de `otp_send_log` (60 s / 5 h / 10 día / global) y `usage_counters` con `GET /internal/costs` están implementados solo en Express. Rust (producción) tiene el OTP honesto de B-03 pero no esos topes ni niveles.
- **Por qué no se cerró aquí:** es lógica nueva grande en el backend canónico; según el prompt maestro corresponde a streams con contrato (C3 identidad y roles, S6) y no a un parche fuera de proceso.
- **Mientras tanto:** la migración `0160` ya crea las tablas en la base compartida, así que el port no necesita migración nueva.


## B-05 · Portales demo Leptos sin token de administración

- **Fecha:** 2026-12-31 (S0-sec)
- **Qué cambió:** Studio, Growth, Contenido, Office, CX, Archify y el listado del Libro de Reclamaciones del motor Rust ahora piden `X-Admin-Token`. Las pestañas demo de `kuota-web` (Leptos/WASM) llaman a esas rutas sin token, así que en producción quedan vacías.
- **Qué falta:** decidir entre dos caminos: un login real de operador para esos portales (contrato C3, roles), o retirar las pestañas demo de la build pública. No se tocó la interfaz original de Kuota App, que no usa esas rutas.
- **Qué se necesita del dueño:** elegir uno de los dos caminos. El token `KUOTA_ADMIN_TOKEN` nunca va dentro del WASM público.