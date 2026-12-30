# Informe de Evaluación Offline · DeepFace KYC (Fases 1 y 2)

> **Generado:** `2026-12-30 04:51 UTC` · **Runner:** `1.0.0-offline` · **Motor:** `ONNX Runtime CPU` (sin TensorFlow ni PyTorch)
> **Privacidad:** Este informe contiene exclusivamente agregados técnicos y estadísticos. Cero imágenes, cero embeddings, cero PII.

## 1. Perfil de ejecución ONNX CPU (medido en entorno aislado)

- **DeepFace:** `0.0.106` · **ONNX Runtime:** `1.32.0` · **Proveedores:** `AzureExecutionProvider, CPUExecutionProvider`
- **CPU / SO:** `8 hilos` · `Windows-11-10.0.26300-SP0`
- **Consumo de memoria RSS (todos los modelos comerciales cargados a la vez):** inicio `132.8 MB` → tras precarga `325.8 MB` → pico `461.8 MB`
- **Integridad SHA-256 de pesos ONNX:** `OK` (9 verificados, 0 alterados)

### Latencia estimada por par completo (2 detecciones + 2 embeddings en CPU)

| Modelo | Detector | Par sin FasNet p50 (ms) | Par sin FasNet p95 (ms) | Par con FasNet p50 (ms) | Par con FasNet p95 (ms) |
|---|---|---:|---:|---:|---:|
| `Facenet512` | `yunet` | 87.38 | 140.26 | 105.08 | 171.68 |
| `Facenet512` | `mtcnn` | 249.34 | 306.84 | 267.04 | 338.26 |
| `GhostFaceNet` | `yunet` | 86.88 | 112.92 | 104.58 | 144.34 |
| `GhostFaceNet` | `mtcnn` | 248.84 | 279.5 | 266.54 | 310.92 |
| `SFace` | `yunet` | 86.02 | 107.2 | 103.72 | 138.62 |
| `SFace` | `mtcnn` | 247.98 | 273.78 | 265.68 | 305.2 |

## 2. Estado de las Puertas de Fase 1 (FAR/FRR) y Fase 2 (Comparación Didit)

- **Estado actual:** `PENDIENTE_MUESTRA_PERUANA_CONSENTIDA` (puerta Go/No-Go **NO aprobada** para activar `FACE_MATCH_ENABLED=1` en producción; el servicio y las integraciones de Fase 3 se construyeron detrás de bandera apagada `FACE_MATCH_ENABLED=0` / `FACE_MATCH_MODE=off` y el SOP operativo está documentado en [`SOP_VERIFICACION_FACIAL_ZONA_GRIS.md`](SOP_VERIFICACION_FACIAL_ZONA_GRIS.md)).
- **Motivo:** No existe en el repositorio ningún conjunto etiquetado de pares reales de DNI peruano + selfie (y por política de seguridad/Ley 29733 nunca se almacenan fotos reales en git ni CI).
- **Muestra mínima requerida fuera de git:** ≥ 300 pares genuinos y ≥ 1,000 pares impostores (estratificados por edad, sexo, lentes, tono de piel, DNI azul vs. DNIe y calidad). Con 1,000 impostores y 0 errores, la cota superior 95 % es ≈ `0.30 %` unilateral (`0.37 %` bilateral Clopper-Pearson); certificar `FAR ≤ 0.1 %` al 95 % requiere ≥ `2,996` impostores independientes (unilateral) o ≥ `3,689` (bilateral).
