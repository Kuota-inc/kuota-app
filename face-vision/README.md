# Kuota Face Vision · Banco Offline (Fases 1–2) y Servicio HTTP ONNX (Fase 3)

> **Estado:** Banco de evaluación offline (Fases 1–2) y servicio HTTP contenedorizado (Fase 3) implementados y probados. **La bandera en backend (`FACE_MATCH_ENABLED=0`, `FACE_MATCH_MODE=off`) permanece apagada por defecto** hasta superar la puerta Go/No-Go de Fase 2 con pares peruanos reales y cerrar el checklist de Ley N.° 29733.

## Endpoints del servicio HTTP (`app/main.py`)

- `POST /v1/face/verify` — Verificación facial 1:1 en memoria. Requiere `X-Timestamp` (±300 s), `X-Signature-V2` (`HMAC-SHA256` sobre `{timestamp}.{canonical_json(body)}`) e `Idempotency-Key`. Devuelve `decision`, `distance`, `threshold_auto`, `threshold_reject`, `model`, `detector`, `metric`, `service_version`, `anti_spoof`, `faces` y `elapsed_ms`. Nunca devuelve imágenes, recortes, embeddings ni `confidence`.
- `GET /healthz` — Liveness del proceso.
- `GET /readyz` — Readiness real (`200` solo cuando los pesos ONNX están cargados; `503` durante arranque).
- `GET /version` — Modelo, detector, versiones exactas y `FACE_IMAGE_SHA`.
- `GET /metrics` — Métricas Prometheus sin PII ni imágenes.

## Arranque local y mock de desarrollo

```powershell
# Opción A: mock liviano en Node (sin Python, mismo contrato HMAC/idempotencia)
npx --prefix backend tsx backend/tools/face-vision-mock.ts

# Opción B: servicio real Python ONNX
$env:DEEPFACE_BACKEND_ENGINE = "onnx"
$env:FACE_VISION_HMAC_SECRET = "dev-face-vision-hmac-secret-32chars-min"
face-vision/.venv/Scripts/uvicorn.exe --app-dir face-vision app.main:app --host 127.0.0.1 --port 8090
```

## Reglas obligatorias

1. **Cero fotos reales en el repositorio ni en CI:** el manifiesto de evaluación y las imágenes deben vivir siempre **fuera de git** (carpeta local cifrada, con consentimiento escrito Ley N.° 29733 art. 13.5 / D.S. N.° 016-2024-JUS art. 8, y borrado tras emitir el informe).
2. **Motor ONNX CPU por defecto (`DEEPFACE_BACKEND_ENGINE=onnx`):** sin TensorFlow ni PyTorch; dependencias fijadas con versión exacta en [`requirements-eval.txt`](requirements-eval.txt).
3. **Licencias comerciales verificadas:** solo se permiten por defecto `Facenet512` (MIT), `GhostFaceNet` (MIT), `SFace` (Apache 2.0) con detectores `yunet` (MIT) y `mtcnn` (MIT), más `FasNet` (Apache 2.0, solo señal auxiliar — ver [`NOTICE`](NOTICE) y [`docs/LICENCIAS_MODELOS.md`](../docs/LICENCIAS_MODELOS.md)). `VGG-Face`, `Buffalo_L`, `ArcFace`, `retinaface` y `scrfd` están bloqueados por defecto.
4. **Calibración y evaluación separadas por sujeto:** `benchmark_kyc.py` divide identidades de forma estrictamente disjunta (cero sujetos compartidos) y excluye pares cruzados.

## Instalación aislada (con `uv` o `venv`, Python 3.12)

```powershell
uv venv face-vision/.venv --python 3.12
uv pip install --python face-vision/.venv/Scripts/python.exe -r face-vision/requirements-eval.txt
```

## 1. Perfil de runtime ONNX CPU + verificación SHA-256 (sin fotos reales)

```powershell
$env:DEEPFACE_BACKEND_ENGINE = "onnx"
face-vision/.venv/Scripts/python.exe face-vision/eval/benchmark_kyc.py `
  --runtime-profile `
  --models Facenet512 GhostFaceNet SFace `
  --detectors yunet mtcnn `
  --output-md docs/EVALUACION_DEEPFACE_KYC_v1.md
```

## 2. Evaluación Fase 1 + Fase 2 contra Didit (sobre pares consentidos fuera de git)

Prepara un CSV externo siguiendo [`eval/manifest.example.csv`](eval/manifest.example.csv) (mínimo **300 pares genuinos** y **1,000 pares impostores**; incluir `didit_face_match_score` y `didit_face_match_status` para la puerta de Fase 2) y ejecuta:

```powershell
$env:DEEPFACE_BACKEND_ENGINE = "onnx"
face-vision/.venv/Scripts/python.exe face-vision/eval/benchmark_kyc.py `
  --manifest C:\ruta\privada\pares_kyc_consentidos.csv `
  --models Facenet512 GhostFaceNet SFace `
  --detectors yunet mtcnn `
  --run-anti-spoof `
  --output-json C:\ruta\privada\eval_v1.json `
  --output-md docs/EVALUACION_DEEPFACE_KYC_v1.md
```

Opcionalmente añade `--spoof-manifest C:\ruta\privada\ataques_fasnet.csv` para calcular `APCER`/`BPCER` indicativos de FasNet (no certificados ISO/IEC 30107-3).

## 3. Pruebas unitarias y verificación ONNX (solo imágenes sintéticas)

```powershell
face-vision/.venv/Scripts/pytest.exe -v face-vision/tests/test_eval_offline.py
```
