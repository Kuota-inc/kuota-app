# Runbook: Calibración FAR/FRR y Despliegue Seguro de `kuota-face-worker` (Opción B)

> **Regla de oro:** En producción, `KUOTA_LOCAL_FACE_MATCH_MODE` arranca en **`OFF`** (Opción C: Didit v3 como único decisor biométrico). Solo se asciende a `SHADOW` y luego `PREFILTER` tras completar los 4 bloques de este runbook. **Nunca** otorga `APPROVED` sin prueba de vida 3D certificada (Didit) o revisión administrativa autenticada (`X-Admin-Token`).

---

## 1. Prerrequisitos legales obligatorios (Ley N.° 29733 y D.S. N.° 016-2024-JUS)

- [ ] `KUOTA S.A.C.` constituida, RUC activo y expediente [ANPD_RNPDP_EXPEDIENTE_KUOTA.md](ANPD_RNPDP_EXPEDIENTE_KUOTA.md) presentado ante la ANPD (`BD-KUOTA-01..05`).
- [ ] DPA firmado con **Railway Corp.** y declarado en Flujo Transfronterizo (Art. 26 D.S. 016-2024-JUS) cubriendo `kuota-app`, **Railway Postgres 18** (`iad`), bucket S3 `kuota-media` y el servicio privado `kuota-face-worker` (junto con Didit).
- [ ] Habilitar respaldos programados y/o PITR en **Railway Postgres 18** (proyecto `courageous-bravery`, región `iad`; actualmente `backup schedules: none`, `PITR: disabled`).
- [ ] Oficial de Datos Personales (ODP) designado y EIPD aprobada para cotejo facial efímero en RAM.
- [ ] Migraciones `0066` y `0067` aplicadas en PostgreSQL (`public.legal_consents.biometric_kyc_accepted`, `public.kyc_face_evaluations`).

---

## 2. Calibración Fase 0 (muestra controlada peruana + CLI `eval_far_frr`)

### A. Plantilla de consentimiento para voluntarios de Fase 0 (uso offline)
Antes de recopilar cualquier par de prueba (equipo, red cercana o comercios piloto en Gamarra), cada participante firma:
> *«Autorizo de manera libre, previa, expresa e informada a Kuota S.A.C. (en constitución) a utilizar mis fotografías de prueba (frente de DNI y selfie) exclusivamente para calibrar métricas estadísticas de error (FAR/FRR) del sistema de verificación de identidad, conforme al art. 13.6 de la Ley N.° 29733. Las imágenes se almacenarán únicamente cifradas en equipo local fuera de servidores públicos/Git, no se transferirán a terceros ni se usarán para entrenar modelos, y serán destruidas de forma verificable en un plazo máximo de **30 días calendario** o ante mi revocatoria inmediata a `privacidad@kuota.pro`.»*

### B. Construcción del CSV de evaluación (`pairs.csv`)
1. Recopilar `N = 50..100` personas distintas (`DNI azul` y `DNIe`, 2–3 condiciones de luz = 150–300 pares `genuine`).
2. Generar pares `impostor` por cruce `(DNI_i, selfie_j)` con `i != j` (`>= 2,450` pares) + al menos `30` *hard negatives* (hermanos, padres/hijos, edad/rasgos similares).
3. Formato CSV:
```csv
pair_id,label,segment,dni_path,selfie_path
g_001,genuine,dni_azul,./privado/p01_dni.jpg,./privado/p01_selfie_luz.jpg
imp_001,impostor,hard_negative,./privado/p01_dni.jpg,./privado/p02_selfie.jpg
```

### C. Ejecución del CLI y compuertas de aprobación (`--enforce-gates`)
```powershell
cd kuota-rs
# Modo 1: desde pares de fotos locales con ONNX Runtime + YuNet (MIT) + AuraFace-v1 (Apache 2.0)
cargo run --release -p kuota-face-worker --bin eval_far_frr -- `
  --pairs-csv .\calibracion\pairs.csv `
  --yunet .\models\face_detection_yunet_2023mar.onnx `
  --embedder .\models\glintr100.onnx `
  --ort-dylib .\ort\onnxruntime.dll `
  --kind AURAFACE_V1 `
  --low 0.30 --high 0.45 `
  --max-far 0.005 --max-frr 0.03 --max-gray 0.15 `
  --enforce-gates

# Modo 2: re-barrido rápido de umbrales desde puntajes ya calculados (sin fotos)
cargo run --release -p kuota-face-worker --bin eval_far_frr -- `
  --scores-csv .\calibracion\scores.csv `
  --low 0.30 --high 0.45 --enforce-gates
```
El binario retorna código `0` únicamente si cumple **FAR `<= 0.5 %`**, **FRR duro `<= 3.0 %`** y **Zona gris `<= 15.0 %`**, imprimiendo AUC ROC, EER, intervalos **Wilson 95 %** y tabla desagregada por segmento (`dni_azul`, `dnie`, `low_light`, `hard_negative`).

---

## 3. Despliegue privado en Railway (`kuota-face-worker`)

1. Crear servicio privado **`kuota-face-worker`** en el proyecto Railway **`courageous-bravery`** (entorno `production`, región `iad`) apuntando al mismo repo `Kuota-inc/kuota-app` con `rootDirectory: "/"` y `dockerfilePath: "Dockerfile.kuota-face-worker"` (o `kuota-rs/crates/kuota-face-worker/Dockerfile` si se usa `rootDirectory: "kuota-rs"`), **sin dominio público**, accesible solo por red interna `http://kuota-face-worker.railway.internal:8090`.
2. Recursos recomendados: **2 vCPU / 2 GB RAM** (con `KUOTA_FACE_MAX_CONCURRENCY=2` y `KUOTA_FACE_ORT_THREADS=2`).
3. Fijar build args `YUNET_SHA256` y `AURAFACE_SHA256` para inmovilizar integridad de pesos en build.
4. Generar secreto compartido de 32+ bytes (`KUOTA_FACE_WORKER_SECRET`) y cargarlo **idéntico** en `kuota-face-worker` y `kuota-server`.
5. Verificar salud interna: `GET http://kuota-face-worker.railway.internal:8090/health` → `engine_ready: true`, `stores_biometrics: false`.

---

## 4. Rollout progresivo y rollback inmediato

| Etapa | Variables en `kuota-server` | Objetivo y criterio de paso |
|---|---|---|
| **0. Apagado (actual)** | `KUOTA_LOCAL_FACE_MATCH_MODE=OFF` | Didit v3 único decisor biométrico; cero llamadas al worker. |
| **1. Sombra (`SHADOW`)** | `KUOTA_LOCAL_FACE_MATCH_MODE=SHADOW`, `KUOTA_FACE_WORKER_URL`, `KUOTA_FACE_WORKER_SECRET` | Evaluar `>= 500` altas reales sin afectar UX. Revisar `GET /api/v1/office/kyc/face-metrics` (con `X-Admin-Token`): `p95_latency_ms < 900`, `WORKER_ERROR < 1%`, `gray_zone_pct <= 15%`. |
| **2. Pre-filtro (`PREFILTER`)** | `KUOTA_LOCAL_FACE_MATCH_MODE=PREFILTER` + umbrales calibrados `KUOTA_FACE_THRESHOLD_LOW/HIGH` | Pide re-captura en fotos sin rostro/borrosas (`422 FACE_RETRY_CAPTURE`), bloquea al 3.er mismatch en 24 h, deriva `GRAY_ZONE` y `PASS_MATCH` a Didit 3D. |
| **Rollback instantáneo** | `KUOTA_LOCAL_FACE_MATCH_MODE=OFF` | Desactiva en caliente en < 30 s sin migraciones ni pérdida de servicio. |

**Retención y ARCO:** `kuota-server` purga automáticamente filas con `> 180 días` en `public.kyc_face_evaluations` al iniciar y suprime de inmediato las trazas del comercio cuando invoca `POST /api/v1/merchants/me/account/delete`.
