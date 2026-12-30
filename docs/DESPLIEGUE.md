# Despliegue

## Arquitectura de Producción Vigente (Vercel Fluid Compute + Supabase)

La API y el portal **Kuota Studio** operan actualmente en **Vercel Fluid Compute** (`https://kuota-studio.vercel.app`, salud en `GET /api/v1/health`) respaldados por **PostgreSQL en Supabase** (Dual-Pool: `coreDb` + `paymentsDb`). El sitio comercial opera en **`https://kuota.pro`** (`Kuota-inc/Kuotaprolanding`).

### Referencia legada: Backend en Railway

Se mantiene `backend/Dockerfile` (`backend/railway.json`) como respaldo/alternativa portable en el servicio legado `kuota-app` de Railway.

```bash
# desde la carpeta del repositorio, con la CLI de Railway iniciada (railway login / railway link)
railway up --service kuota-app --ci
curl https://<dominio>/api/v1/health
```

- Las migraciones (`backend/migrations/`) se aplican al arrancar mientras `KUOTA_AUTO_MIGRATE=1`. Cada migración se registra en
  `schema_migrations` y corre una sola vez.
- **Antes de desplegar:** `npm run check` y `bash security-tests/run-local.sh`. **Después:**
  `PENTEST_BASE=https://<dominio> node security-tests/pentest.mjs --safe` (solo pruebas no destructivas).
- **Reversar:** en Vercel o Railway, redesplegar la versión anterior; si hubo una migración, revisar si es reversible antes de
  volver (hasta ahora las migraciones solo agregan tablas y columnas o limpian datos de ejemplo; no borran columnas en uso).
- Alternativa en Google Cloud (Cloud Run + Cloud SQL, con el job de migraciones): [BACKEND-GCP.md](BACKEND-GCP.md) y el
  trabajo `deploy-staging` del CI, apagado hasta configurar sus variables del repositorio.

### Servicio independiente de visión facial (`face-vision/`, apagado por defecto)

- **Topología de producción verificada (`2026-12-30`):** `kuota-app` en Railway (`courageous-bravery` · `production`) corre actualmente el servidor **100 % Rust** (`Dockerfile.kuota-rust` → `/usr/local/bin/kuota-server`) junto a `Postgres` (`postgres-ssl:18`) en la región **`iad` (US-East Virginia, EE. UU.)** con `DIDIT_API_KEY` activo. Tanto el backend Express (`backend/`) como el backend Rust (`kuota-rs/`) comparten el mismo contrato HMAC-SHA256 hacia `face-vision`.
- **Regla de despliegue:** DeepFace/ONNX **nunca** corre en Vercel Fluid Compute. Vive en un contenedor dedicado sin estado ([`face-vision/Dockerfile`](../face-vision/Dockerfile), [`face-vision/railway.json`](../face-vision/railway.json), [`face-vision/render.yaml`](../face-vision/render.yaml)) con `1–2 vCPU` y `2 GB RAM` en CPU (pico medido `461.8 MB` RSS con `onnxruntime==1.32.0`, sin GPU).
- **Región y transferencia internacional:** si despliegas `kuota-face-vision` dentro del mismo proyecto Railway (`iad` · red privada `http://kuota-face-vision.railway.internal:8090`), se minimiza la latencia con `kuota-app`; si migras a Sudamérica (p. ej. Cloud Run `southamerica-east1` São Paulo), **toda región fuera de Perú constituye flujo transfronterizo de datos biométricos** y está declarada en `/legal/privacidad`, `/landing/privacidad`, [ANPD_RNPDP_EXPEDIENTE_KUOTA.md](ANPD_RNPDP_EXPEDIENTE_KUOTA.md) y [LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md](LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md).
- **Puertas antes de producción:**
  1. Superar Fase 1 y Fase 2 offline ([`EVALUACION_DEEPFACE_KYC_v1.md`](EVALUACION_DEEPFACE_KYC_v1.md) y [`LICENCIAS_MODELOS.md`](LICENCIAS_MODELOS.md)).
  2. Activar primero `FACE_MATCH_ENABLED=1` con `FACE_MATCH_MODE=shadow` durante ≥ 2 semanas o ≥ 100 verificaciones reales (sin afectar decisiones).
  3. Solo si la telemetría de `shadow` es favorable y Operaciones garantiza revisión de zona gris en **≤ 24 horas hábiles** (dueño: Operaciones/Riesgos vía `POST /api/v1/internal/kyc/:publicId/review` o `kuota-office`, sin acceso a imágenes; de no existir SLA < 24 h, desactivar cola de zona gris con `FACE_GRAY_ZONE_REVIEW_ENABLED=0` y usar reintento guiado), pasar a `FACE_MATCH_MODE=enforce` (solo escala `APPROVED → IN_REVIEW`, nunca aprueba sola).
- **Operación, zona gris, deriva y CI:** ver procedimiento operativo completo en [`SOP_VERIFICACION_FACIAL_ZONA_GRIS.md`](SOP_VERIFICACION_FACIAL_ZONA_GRIS.md) (monitoreo semanal vía `GET /api/v1/internal/kyc/face-metrics` y `GET /api/v1/office/kyc/face-metrics`) y pipeline automatizado en [`.github/workflows/face-vision-ci.yml`](../.github/workflows/face-vision-ci.yml) (pytest + build Docker + smoke `--read-only --network none`).
- **Rollback:** servicio sin estado; redesplegar la etiqueta anterior de imagen Docker sin migraciones de BD. Apagado inmediato poniendo `FACE_MATCH_ENABLED=0`.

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

## APK de Android

1. **Una sola vez:** crear el almacén de claves con `keytool -genkeypair -v -keystore kuota-release.jks -alias kuota -keyalg RSA -keysize 2048 -validity 10000`,
   guardarlo **fuera del repositorio** con una copia de respaldo, y copiar `frontend/android/keystore.properties.example`
   a `keystore.properties` con su ruta y contraseñas. Sin ese archivo no se pueden publicar actualizaciones.
2. Crear `frontend/.env.android` con `VITE_API_BASE=https://<dominio>/api/v1`.
3. Compilar: `cd frontend && npm run apk:release` → `frontend/android/app/build/outputs/apk/release/app-release.apk`
   (R8 activado, no depurable, tokens en el Keystore).
4. Auditar: `node security-tests/apk-audit.mjs` (firma, depuración, HTTP plano, secretos, política de red, pinning).
5. Publicar: copiar a `releases/Kuota.apk`, actualizar el SHA-256 en `releases/README.md` y subirlo al release de GitHub:

   ```bash
   gh release upload v0.1.0-pitch releases/Kuota.apk --clobber
   ```

   El release `v0.1.0-pitch` es el del código QR de descarga: el nombre del archivo en el release es `kuota.apk`.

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
