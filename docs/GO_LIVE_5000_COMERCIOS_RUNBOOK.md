# Runbook de Salida a Producción — Kuota 5,000+ Comercios (Perú)

> **Estado del código (`v5.22.0`):** Todos los cuellos de botella de software (bloqueos al apagar `KUOTA_SANDBOX=0`, caché RENIEC persistente en Postgres, PgBouncer Transaction Pooler, Upstash Redis rate limiting, desactivación segura de `pg_listen` en serverless, lotes paralelos de `outbox` y cierre diario 9 PM, verificación incremental `audit_log` y OSE/SUNAT multi-comercio) ya están implementados y probados.
>
> Este runbook reúne los pasos **externos / operativos / legales** exactos para encender Kuota para más de 5,000 comercios reales en Perú.

---

## Fase 1 · Desbloqueo P0 (habilitar los primeros 100 comercios reales)

### 1.1 Canal OTP productivo inmediato (Twilio SMS + Meta WhatsApp)
1. **Twilio SMS (30 min — desbloquea OTP hoy sin esperar a Meta):**
   - Crear cuenta pagada en Twilio, habilitar Perú (`+51`) en *Messaging → Settings → Geo Permissions*.
   - Comprar número o Messaging Service y cargar en Vercel (`kuota-studio`):
     - `TWILIO_ACCOUNT_SID`
     - `TWILIO_AUTH_TOKEN`
     - `TWILIO_FROM_NUMBER`
2. **Meta WhatsApp Cloud API (`Kuota's App`):**
   - Completar la verificación comercial en `https://business.facebook.com/latest/settings/security_center/` con Ficha RUC de Kuota S.A.C.
   - Generar Token de Usuario del Sistema permanente y crear la plantilla `AUTHENTICATION` llamada `kuota_otp_auth` (idioma `es`, botón copiar código).
   - Cargar `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_OTP_TEMPLATE_NAME=kuota_otp_auth`.
   - Para que 5,000 comercios conecten su propio WhatsApp en 3 clics, habilitar **Meta Embedded Signup (Tech Provider)** y cargar `META_APP_ID` + `META_EMBEDDED_SIGNUP_CONFIG_ID` (ya soportado por `agentMetaSignup.routes.ts`).

### 1.2 Pasarela 360 Pay Producción + Apagado de Sandbox
1. Firmar contrato comercial con 360 Pay confirmando:
   - API Key de producción (`https://api.360pay.pe/v1`) con **Partner API** habilitada (`POST /businesses`, `/businesses/:id/hooks`, `/coupons`, `/settlements`).
   - Modo contractual de liquidación 48 h (`BUSINESS_HOURS` o `CALENDAR_HOURS`).
2. Configurar en Vercel (`kuota-studio`):
   - `KUOTA_360PAY_BASE_URL=https://api.360pay.pe/v1`
   - `KUOTA_360PAY_API_KEY=<api-key-prod>`
   - `KUOTA_360PAY_HOOK_ID=<hook-id-prod>`
   - `KUOTA_WEBHOOK_SECRET=<whsec-prod>`
   - `KUOTA_SETTLEMENT_CALENDAR_MODE=BUSINESS_HOURS` (o `CALENDAR_HOURS` según contrato)
   - `KUOTA_SANDBOX=0`
   - `KUOTA_CCI_VERIFY_MODE=format_plus_360pay` (o `strict_cce` cuando se contrate API CCE directa).

### 1.3 Decolecta RENIEC + SUNAT (plan pago)
- Subir la cuenta `Kuota-inc` de plan gratuito (100 consultas/mes) a plan pago (>= 10,000 consultas/mes).
- El backend ya incluye caché L1 (memoria 24 h) + **L2 PostgreSQL 30 días** (`public.reniec_identity_cache`, migración `0064`), lo que reduce el consumo real en 50–80 %.

### 1.4 Google Play Store + Play Integrity
1. Completar registro de Google Play Console (\$25 pago único) y subir el `.aab` release firmado (`pe.kuota.app`).
2. Vincular proyecto GCP `kuota-android-pe` en *Play Console → Integridad de la app*.
3. Copiar la huella **SHA-256 de App Signing key certificate** y añadirla a `KUOTA_ANDROID_SHA256_CERT_FINGERPRINTS` en Vercel (para que `/.well-known/assetlinks.json` y el retorno de Didit KYC abran el APK automáticamente).
4. Arrancar en prueba cerrada (20 testers) con `KUOTA_PLAY_INTEGRITY_MODE=warn`, verificar métricas sin falsos positivos y pasar a `KUOTA_PLAY_INTEGRITY_MODE=enforce` antes de abrir a 5,000 comercios.

---

## Fase 2 · Blindaje de Escala 5,000+ Comercios (Infraestructura)

### 2.1 Vercel Pro + Supabase Pro (PgBouncer Transaction Pooler)
1. **Vercel Pro (\$20+/mes):** habilita crons `*/15 * * * *` (`api/maintenance.mjs`), límites altos de ancho de banda y concurrencia Fluid Compute.
2. **Supabase Pro + Compute Small/Medium (\$75–\$135/mes):**
   - `DATABASE_URL` → **Transaction Pooler (puerto `6543`, `?pgbouncer=true`)** con usuario miembro de `kuota_core_rw`.
   - `PAYMENTS_DATABASE_URL` → **Transaction Pooler (puerto `6543`, `?pgbouncer=true`)** con usuario miembro de `kuota_payments_rw`.
   - `MIGRATE_DATABASE_URL` → **Conexión directa / Session Pooler (puerto `5432`)** del usuario dueño del esquema (usada solo en `npm run migrate`).
   - `KUOTA_PG_PREFER_POOLER=1` y `KUOTA_DISABLE_PG_LISTEN=1`.
3. **SQL único para crear roles aislados y `search_path` compatible con PgBouncer (ejecutar 1 vez como superusuario/dueño):**
   ```sql
   -- Crear usuarios login con contraseñas fuertes (reemplazar <STRONG_PASS_*>)
   CREATE USER kuota_core_app WITH PASSWORD '<STRONG_PASS_CORE>';
   GRANT kuota_core_rw TO kuota_core_app;
   ALTER ROLE kuota_core_app SET search_path = public;

   CREATE USER kuota_payments_app WITH PASSWORD '<STRONG_PASS_PAYMENTS>';
   GRANT kuota_payments_rw TO kuota_payments_app;
   ALTER ROLE kuota_payments_app SET search_path = payments, public;
   ```

### 2.2 Upstash Redis + Cloudflare R2 + FCM + Resend
1. **Upstash Redis (región más cercana a Vercel backend, ej. `us-east-1`):**
   - Pegar `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN` en Vercel.
   - Automáticamente mueve `rateLimit()` fuera de `payments.rate_limit_buckets` y activa el bus realtime serverless sin conexiones PG persistentes.
2. **Cloudflare R2 (`KUOTA_S3_*`, \$0 egress):**
   - Crear bucket `kuota-media`, dominio público `media.kuota.pro` y cargar `KUOTA_S3_ENDPOINT`, `KUOTA_S3_BUCKET`, `KUOTA_S3_ACCESS_KEY_ID`, `KUOTA_S3_SECRET_ACCESS_KEY`, `KUOTA_S3_PUBLIC_BASE_URL`.
3. **Firebase Cloud Messaging (FCM HTTP v1):**
   - Descargar JSON de cuenta de servicio de Firebase y cargarlo en `FIREBASE_SERVICE_ACCOUNT_JSON` (el APK ya incluye `google-services.json`).
4. **Resend (`kuota.pro`):**
   - Verificar registros SPF, DKIM y DMARC del dominio `kuota.pro` en Resend.
   - Cargar `RESEND_API_KEY`, `KUOTA_MAIL_FROM=Kuota <avisos@kuota.pro>`, `KUOTA_COMPLAINTS_EMAIL=reclamos@kuota.pro`.
5. **Secretos dedicados y alertas Ops:**
   - Generar valores únicos de ≥32 bytes para `KUOTA_AUDIT_HMAC_SECRET`, `KUOTA_TOKEN_ENC_KEY`, `KUOTA_ADMIN_READ_TOKEN`, `KUOTA_ADMIN_OPS_TOKEN`, `KUOTA_ADMIN_SECOND_TOKEN`, `KUOTA_METRICS_TOKEN`, `KUOTA_OPS_ALERT_WEBHOOK_URL`.
   - Rotar credenciales de `kuota-cx/.env` y aplicar la migración RLS pendiente en Supabase de `kuota-growth`.

### 2.3 Drenaje de alto volumen a las 9:00 PM Lima (opcional >2,000 comercios activos/día)
- `api/maintenance.mjs` procesa hasta **150 jobs outbox** y **120 cierres diarios** por ejecución con concurrencia 8 y presupuesto de tiempo acotado (`has_more_work: true` si quedan pendientes).
- Si más de 120 comercios cierran simultáneamente a las 21:00 Lima, configurar un schedule en **Upstash QStash** o **GitHub Actions / Cron externo** cada **2 minutos entre 21:00 y 21:30 Lima** llamando a `POST https://kuota-studio.vercel.app/api/v1/internal/maintenance/run` con `Authorization: Bearer $KUOTA_ADMIN_OPS_TOKEN` (drena >3,500 cierres en 20 minutos).

---

## Fase 3 · Cumplimiento Legal y Regulatorio (Perú)

### 3.1 Registro Nacional de Protección de Datos Personales (ANPD — Ley N.° 29733)
Inscribir ante el Ministerio de Justicia y Derechos Humanos (trámite digital RNPDP) los **4 bancos de datos** de Kuota:
1. **Comercios Afiliados Kuota:** DNI/CE, nombres, teléfono, RUC, dirección comercial, CCI, historial de ventas y KYC (resumen Didit, sin biometría almacenada).
2. **Compradores y Usuarios Agentic Kuota:** teléfono, nombres, direcciones de entrega, historial de pedidos y preferencias de gasto.
3. **Libro de Reclamaciones Virtual:** DNI/CE, nombres, correo, teléfono, detalle del reclamo/queja y respuesta.
4. **Prospectos Comerciales (Landing / Growth):** nombre, correo, teléfono, rubro.

**Flujo transfronterizo de datos a declarar:**
| Proveedor | País / Región | Finalidad |
|---|---|---|
| Vercel Inc. | EE. UU. (`iad1`) | Hosting API, landing y almacenamiento temporal |
| Supabase Inc. / AWS | EE. UU. | Base de datos PostgreSQL transaccional |
| Upstash Inc. | EE. UU. | Rate limiting y caché efímero sin PII sensible |
| Cloudflare R2 | Global / EE. UU. | Almacenamiento de fotos de productos y vouchers |
| Google Cloud (Gemini / Firebase) | EE. UU. | OCR de DNI/vouchers, Kuota Lens y Push FCM |
| Didit Verification | UE / EE. UU. | Verificación biométrica de identidad KYC |
| Twilio / Meta Platforms | EE. UU. | Envío de códigos OTP y mensajería WhatsApp |
| Sentry (Functional Software) | EE. UU. | Monitoreo técnico de errores (con redacción PII) |
| Resend Inc. | EE. UU. | Correo transaccional y constancias de reclamos |

### 3.2 Indecopi — Libro de Reclamaciones Virtual
- Plazo legal máximo de respuesta: **15 días hábiles improrrogables** (Ley N.° 29571 / D.S. 101-2022-PCM).
- Asignar responsable diario que revise `reclamos@kuota.pro` y el panel `/ops`, responda desde Kuota (envía correo automático con sello de fecha) y archive respaldo por 2 años.

### 3.3 BCRP y SBS/UIF
- **Pagos (360 Pay):** validar con asesoría legal el encuadre contractual frente a la **Circular BCRP N.° 0026-2026** (Aceptadores de Pagos, vigencia 1 ene 2027).
- **Crédito / BNPL (`aKuotas!`):** mantener **apagado** hasta contar con inscripción en el Registro de Empresas de Préstamos (Res. SBS N.° 650-2024), Oficial de Cumplimiento ante la UIF-Perú y Manual SPLAFT.

---

## Fase 4 · Rollout Progresivo y Verificación Pre-Vuelo

1. Ejecutar diagnóstico en vivo (debe reportar `ready_for_live: true` y 100 % verde):
   ```powershell
   Invoke-RestMethod -Uri "https://kuota-studio.vercel.app/api/v1/health/deep" | ConvertTo-Json -Depth 5
   Invoke-RestMethod -Uri "https://kuota-studio.vercel.app/api/v1/internal/ops/golive-readiness" -Headers @{ Authorization = "Bearer $env:KUOTA_ADMIN_READ_TOKEN" } | ConvertTo-Json -Depth 5
   ```
2. **Oleadas recomendadas (no abrir de 0 a 5,000 en un solo día):**
   - **Oleada 1 (Días 1–3):** 20–50 comercios piloto (Gamarra / prueba cerrada Play Store) → validar OTP, Yape/Plin en Xiaomi/Samsung/Honor, abono real 360 Pay 48 h y cierre 9 PM.
   - **Oleada 2 (Días 4–10):** 500 comercios → revisar latencia p95 en `/ops/db-stats`, cuota Decolecta/Gemini/Didit y volumen de soporte WhatsApp.
   - **Oleada 3 (Días 11–21):** 2,000 → 5,000+ comercios → activar `KUOTA_PLAY_INTEGRITY_MODE=enforce` y escalar Supabase Compute según CPU/conexiones.
