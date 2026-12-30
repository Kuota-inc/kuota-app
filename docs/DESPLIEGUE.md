# Despliegue

## Arquitectura de Producción Vigente (Railway 100 % Rust + Vercel Fluid Compute + Supabase)

- **Backend Core 100 % Rust (Railway):** `https://kuota-app-production.up.railway.app` (`kuota-rs` vía `Dockerfile.kuota-rust` → `/usr/local/bin/kuota-server`, `v5.25.0`, salud en `GET /api/v1/health/deep`), respaldado por **PostgreSQL 18** (`69` migraciones SQLx con separación de roles `MIGRATE_DATABASE_URL` + `DATABASE_URL`).
- **Paridad API + Kuota Studio y portales (Vercel Fluid Compute):**
  - `https://kuota-studio.vercel.app` (Express 5 + `68` migraciones, Kuota Studio, `/app`, `/agentic/sandbox`, salud en `GET /api/v1/health`) respaldado por **Supabase PostgreSQL Dual-Pool** (`coreDb` + `paymentsDb`) + **Upstash Redis**.
  - Portales operativos en Vercel desde `main`: `https://auditoria-archify.vercel.app` (PIN server-side), `https://kuota-contenido.vercel.app` (CRM Growth + Feature Tracker), `https://kuota-growth-office.vercel.app` (Oficina Pixel GBA) y `https://kuota-cx.vercel.app` (Kuota CX).
- **Sitio comercial:** **`https://kuota.pro`** (`Kuota-inc/Kuotaprolanding`, Astro 7 + hardening HSTS/CSP/XFO).

### Despliegue del Backend Rust en Railway (`kuota-rs`)

Railway despliega automáticamente cada push a `main` en `Kuota-inc/kuota-app` usando `Dockerfile.kuota-rust`. También puede invocarse manualmente vía CLI:

```bash
railway up --service kuota-app --ci
curl https://kuota-app-production.up.railway.app/api/v1/health/deep
```

- Las migraciones (`kuota-rs/migrations/` en Rust y `backend/migrations/` en Express) se registran en `schema_migrations` y corren una sola vez.
- **Antes de desplegar:** `npm run check`, `cargo test --manifest-path kuota-rs/Cargo.toml` y `bash security-tests/run-local.sh`. **Después:**
  `PENTEST_BASE=https://<dominio> node security-tests/pentest.mjs --safe` (solo pruebas no destructivas).
- **Reversar:** en Railway o Vercel, redesplegar la versión anterior; si hubo una migración, revisar reversibilidad antes de volver (las migraciones solo agregan tablas/columnas; no eliminan columnas en uso).
- Alternativa en Google Cloud (Cloud Run + Cloud SQL): [BACKEND-GCP.md](BACKEND-GCP.md).

### Microservicio privado de verificación facial (`kuota-face-worker`, 100 % Rust, apagado por defecto)

- **Topología de producción verificada (`2026-12-30`):** `kuota-app` en Railway (`courageous-bravery` · `production`) corre el servidor **100 % Rust** (`Dockerfile.kuota-rust` → `/usr/local/bin/kuota-server`, `v5.25.0`) junto a `Postgres` (`postgres-ssl:18`, `69` migraciones) con `DIDIT_API_KEY` activo. El antiguo prototipo Python `face-vision/` fue retirado y reemplazado por el crate **`kuota-rs/crates/kuota-face-worker`** (`PR #56`–`#58`).
- **Regla de despliegue:** la inferencia ONNX (`YuNet` MIT + alineamiento `Umeyama` 5-point + `AuraFace-v1 / SFace` Apache 2.0 vía `ort`) **nunca** corre en Vercel Fluid Compute. Vive en un contenedor privado aislado sin estado ([`Dockerfile.kuota-face-worker`](../Dockerfile.kuota-face-worker) / [`kuota-rs/crates/kuota-face-worker/Dockerfile`](../kuota-rs/crates/kuota-face-worker/Dockerfile)) detrás de `KUOTA_LOCAL_FACE_MATCH_MODE=OFF|SHADOW|PREFILTER` con firma HMAC-SHA256 inter-servicio y cero persistencia de imágenes ni embeddings (Ley 29733).
- **Región y transferencia internacional:** desplegar `kuota-face-worker` dentro de la red privada del proyecto Railway minimiza la latencia con `kuota-app`; toda región fuera de Perú constituye flujo transfronterizo de datos biométricos y está declarada en `/legal/privacidad`, `/landing/privacidad`, [ANPD_RNPDP_EXPEDIENTE_KUOTA.md](ANPD_RNPDP_EXPEDIENTE_KUOTA.md) y [LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md](LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md).
- **Calibración y puertas antes de producción:**
  1. Ejecutar el calibrador CLI `eval_far_frr` (IC 95 % Wilson) y revisar [`KYC_FACE_WORKER_CALIBRACION_Y_DESPLIEGUE.md`](KYC_FACE_WORKER_CALIBRACION_Y_DESPLIEGUE.md), [`EVALUACION_DEEPFACE_KYC_v1.md`](EVALUACION_DEEPFACE_KYC_v1.md) y [`LICENCIAS_MODELOS.md`](LICENCIAS_MODELOS.md).
  2. Activar primero `KUOTA_LOCAL_FACE_MATCH_MODE=SHADOW` durante ≥ 2 semanas o ≥ 100 verificaciones reales (sin afectar decisiones).
  3. Solo si la telemetría de `SHADOW` es favorable y Operaciones garantiza revisión de zona gris en **≤ 24 horas hábiles** (vía `POST /api/v1/internal/kyc/:publicId/review` o `/api/v1/office/kyc/*` con `X-Admin-Token`, sin acceso a imágenes), habilitar `PREFILTER` (solo escala a revisión manual, nunca aprueba sola).
- **Operación, telemetría y CI:** ver [`SOP_VERIFICACION_FACIAL_ZONA_GRIS.md`](SOP_VERIFICACION_FACIAL_ZONA_GRIS.md) (monitoreo semanal vía `GET /api/v1/office/kyc/face-metrics` con `X-Admin-Token` y purga automática a 180 días) y CI en [`.github/workflows/kuota-rust-ci.yml`](../.github/workflows/kuota-rust-ci.yml).
- **Rollback:** servicio sin estado; desactivar de inmediato configurando `KUOTA_LOCAL_FACE_MATCH_MODE=OFF`.

## Variables de entorno

La lista completa y comentada está en [`backend/.env.example`](../backend/.env.example). En producción
(`NODE_ENV=production`) son obligatorios, con **mínimo 32 caracteres** cada uno:

| Variable | Uso |
|---|---|
| `DATABASE_URL` / `PAYMENTS_DATABASE_URL` | Postgres del núcleo y de la zona de dinero (dos usuarios distintos). |
| `KUOTA_LINK_SIGNING_KEY` | Firma del monto de cada link de cobro. |
| `KUOTA_WEBHOOK_SECRET` | Firma de los webhooks de 360pay (`whsec_…`). |
| `KUOTA_SESSION_SECRET` | Sesiones y tokens de identidad. |
| `KUOTA_PIN_PEPPER` | Pimienta del hash de los PIN (cambiarla invalida todos los PIN). |
| `KUOTA_ADMIN_TOKEN` | Rutas `/api/v1/internal/*`. |

Otras que conviene fijar: `KUOTA_PAY_BASE_URL` (dominio público de la página de pago), `KUOTA_CORS_ORIGINS`,
`KUOTA_TRUST_PROXY=1` (detrás de proxy; en Vercel y Railway se activa solo), `KUOTA_REQUIRE_MERCHANT_TOKEN` (por defecto
obligatorio en producción), los datos de la empresa (`KUOTA_COMPANY_*`, `KUOTA_CONTACT_EMAIL`) y el correo
(`KUOTA_SMTP_URL` o `RESEND_API_KEY`). **Los secretos los carga una persona en Vercel (o Railway en el respaldo); nunca van al repositorio.**

La app (APK) usa `VITE_API_BASE`, `VITE_SUPPORT_WHATSAPP` y `VITE_FEE_PCT` al compilarse (ver
[`frontend/.env.example`](../frontend/.env.example)).

## APK y AAB de Android (`v5.25.0` · `versionCode 51`)

1. **Una sola vez:** crear el almacén de claves con `keytool -genkeypair -v -keystore kuota-release.jks -alias kuota -keyalg RSA -keysize 2048 -validity 10000`,
   guardarlo **fuera del repositorio** con una copia de respaldo, y copiar `frontend/android/keystore.properties.example`
   a `keystore.properties` con su ruta y contraseñas. Sin ese archivo no se pueden publicar actualizaciones.
2. Compilar las librerías nativas Rust JNI (`libkuota_android_jni.so` para `arm64-v8a`, `armeabi-v7a`, `x86_64`) y crear `frontend/.env.android` con `VITE_API_BASE=https://kuota-app-production.up.railway.app/api/v1`.
3. Compilar APK y AAB firmados: `cd frontend && npm run apk:release` (y `./gradlew bundleRelease` para Play Store AAB; R8 activado, no depurable, tokens en el Keystore).
4. Auditar: `node security-tests/apk-audit.mjs` (firma, depuración, HTTP plano, secretos, política de red, pinning).
5. Publicar: actualizar el SHA-256 en [releases/README.md](../releases/README.md) y subir los artefactos firmados al release oficial de GitHub:

   ```bash
   gh release create v5.25.0 releases/Kuota-v5.25.0.apk releases/Kuota-v5.25.0.aab --title "Kuota v5.25.0"
   ```

   Para Google Play Console, subir el `.aab` y añadir el SHA-256 de App Signing a `KUOTA_ANDROID_SHA256_CERT_FINGERPRINTS`.

**Fecha de vencimiento de los pines de certificado:** `frontend/android/app/src/main/res/xml/network_security_config.xml`
fija las CA raíz del hosting con vencimiento `2027-12-31`. Antes de esa fecha hay que publicar una versión con los pines
revisados, o los celulares dejarán de conectarse. Si se cambia de hosting o de dominio, revisarlos de inmediato.

## Antes de mover dinero real

Hoy todo funciona en **modo simulado** (`KUOTA_SANDBOX=1`, hallazgo `SBX-01` aceptado). Pendiente antes de operar con dinero:

- [ ] Constituir la sociedad (`KUOTA S.A.C.`), obtener RUC y firmar Pacto de Socios + Cesión de IP (`JUZ-127`).
- [ ] Firmar contrato productivo con **360 Pay** y definir con abogado el rol de **Aceptador de Pagos** bajo la **Circular BCRP 0026-2026** (vig. 1 ene 2027, `JUZ-128`).
- [ ] Conectar **360 Pay** y **Didit KYC** de producción (API key, hook `PAYMENT_PAID`, `KUOTA_WEBHOOK_SECRET`, retirar aprobación demo) y **apagar `KUOTA_SANDBOX`** (`JUZ-47`); verificar con la batería que el simulador responde 404.
- [ ] Si se activa **`aKuotas!`**, completar Registro previo ante UIF-Perú (Res. SBS 650-2024), Oficial de Cumplimiento, SPLAFT, Hoja Resumen TCEA y confirmación bancaria de cuotas (`JUZ-129`, `JUZ-108`).
- [ ] Cargar los datos legales reales (`KUOTA_COMPANY_NAME`, `KUOTA_COMPANY_RUC`, `KUOTA_COMPANY_ADDRESS`, `KUOTA_CONTACT_EMAIL`) en Vercel y `kuota.pro` (`JUZ-130`).
- [ ] Configurar el correo de avisos (SMTP o Resend) y el WhatsApp oficial de soporte (`VITE_SUPPORT_WHATSAPP`).
- [ ] Revisar el [informe de cumplimiento](CUMPLIMIENTO-REGULATORIO.md) y los textos legales con un abogado.
- [ ] Verificar dominio propio (`kuota.pro`), copias de seguridad automáticas de Postgres, alertas de errores y plan de incidentes ANPD en 48 h.
- [ ] Revisar con un abogado la licencia del repositorio (`LICENSE`) y qué documentos pueden seguir siendo públicos.
