# Licencias de Modelos y Motores · Verificación Facial KYC (DeepFace)

> **Alcance:** Auditoría técnica y de propiedad intelectual previa a producción para el componente de verificación facial (`face-vision/`).  
> **Principio rector:** La licencia MIT de la librería `deepface` **no** otorga licencia comercial sobre los pesos preentrenados que descarga. Cada modelo de reconocimiento, detector y clasificador anti-spoofing hereda la licencia de su repositorio de pesos y de sus datos de entrenamiento.  
> **Versión auditada:** `2026-12-29` · `DEEPFACE_BACKEND_ENGINE=onnx` (cero TensorFlow, cero PyTorch).

---

## 1. Motor de ejecución y librerías base (fijadas con versión exacta)

| Componente | Versión exacta | Licencia | Uso en Kuota |
|---|---|---|---|
| `deepface` (`serengil/deepface`) | `0.0.106` | **MIT** | Framework envoltorio de extracción/representación/distancia en modo ONNX |
| `onnxruntime` (`microsoft/onnxruntime`) | `1.32.0` | **MIT** | Motor de inferencia CPU por defecto (huella total del entorno Python ~389 MB) |
| `opencv-python-headless` / `opencv-contrib-python-headless` | `5.1.0.95` | **Apache 2.0** | Decodificación en memoria (`imdecode`), preprocesamiento y soporte YuNet/SFace |
| `numpy` | `2.6.0` | **BSD-3-Clause** | Álgebra vectorial y distancia coseno |
| `scipy` | `1.18.1` | **BSD-3-Clause** | Intervalos exactos Clopper-Pearson (evaluación offline) |

> **Regla de control de cambios:** Queda prohibido instalar `deepface` o sus dependencias sin versión exacta (`==`) en `requirements.txt` / `requirements-eval.txt`. Un `pip install deepface` sin versión puede alterar silenciosamente modelos, preprocesamiento o umbrales.

---

## 2. Matriz de licencias de pesos (reconocimiento, detección y anti-spoofing)

### 2.1 Modelos de reconocimiento facial (embeddings)

| Modelo | Archivo ONNX (`deepface==0.0.106`) | Dim. | Umbral coseno default* | Licencia de código / pesos | Veredicto Kuota |
|---|---|---|---|---|---|
| **`Facenet512`** | `facenet512_weights.onnx` (89.60 MB) | 512 | `0.30` | **MIT** (`davidsandberg/facenet`; exportado a ONNX en `serengil/deepface_models`) | **APTO (Principal de referencia)** |
| **`GhostFaceNet`** | `ghostfacenet_v1.onnx` (16.64 MB) | 512 | `0.65` | **MIT** (`HamadYA/GhostFaceNets`, release `v1.2`) | **APTO (Retador ligero CPU)** |
| **`SFace`** | `face_recognition_sface_2021dec.onnx` (36.90 MB) | 128 | `0.593` | **Apache 2.0** (`opencv/opencv_zoo`) | **APTO (Línea base Apache 2.0; requiere `NOTICE`)** |
| **`Facenet`** | `facenet_weights.onnx` | 128 | `0.40` | **MIT** (`davidsandberg/facenet`) | Apto, menor precisión que `Facenet512` |
| `Dlib` | — | 128 | `0.07` | Boost Software License 1.0 | Apto, más lento y fuera de ONNX |
| **`ArcFace`** | `arcface_weights.onnx` | 512 | `0.68` | Código MIT, **pesos derivados de datos/modelos InsightFace (restricción no comercial)** | **EXCLUIDO de producción** salvo licencia comercial escrita |
| **`Buffalo_L`** | `buffalo_l/webface_r50.onnx` | 512 | `0.55` | Código MIT, **pesos InsightFace solo investigación no comercial** | **PROHIBIDO en producción** sin licencia comercial |
| **`VGG-Face`** *(default de DeepFace)* | `vgg_face_weights.onnx` | 4096 | `0.68` | **Solo investigación no comercial** (Oxford VGG) | **PROHIBIDO en producción** |
| `OpenFace`, `DeepFace`, `DeepID` | Varios | 128–160 | Varios | Modelos obsoletos de baja precisión | **NO USAR** |

*\*Los umbrales por defecto provienen de benchmarks públicos y **no** son política de producción sin calibración en datos peruanos.*

### 2.2 Detectores faciales

| Detector | Archivos ONNX (`deepface==0.0.106`) | Licencia de código / pesos | Veredicto Kuota |
|---|---|---|---|
| **`yunet`** | `face_detection_yunet_2023mar.onnx` (0.22 MB) | **MIT** (`opencv/opencv_zoo`) | **APTO (Principal comercialmente limpio y rápido en CPU)** |
| **`mtcnn`** | `mtcnn_pnet.onnx` (0.03 MB), `mtcnn_rnet.onnx` (0.39 MB), `mtcnn_onet.onnx` (1.49 MB) | **MIT** (`timesler/facenet-pytorch` / `ipazc/mtcnn`) | **APTO (Retador comercialmente limpio)** |
| **`centerface`** | `centerface.onnx` | **MIT** (`Star-Clouds/CenterFace`) | Apto como alternativa ligera |
| **`retinaface`** | `retinaface.onnx` (`retina-face==0.0.19`) | Código wrapper **MIT**, pero **pesos ResNet50 originados en InsightFace (restricción no comercial)** | **SOLO referencia offline en Fase 1.** No pasar a producción sin licencia comercial escrita de InsightFace |
| **`scrfd`** | Varios | Ecosistema **InsightFace** (misma restricción no comercial en pesos) | **EXCLUIDO de producción** sin licencia comercial escrita |

### 2.3 Anti-spoofing pasivo (solo señal auxiliar / pre-filtro)

| Modelo | Archivos ONNX (`deepface==0.0.106`) | Licencia | Alcance y límite obligatorio |
|---|---|---|---|
| **`FasNet` (`MiniFASNetV2` + `MiniFASNetV1SE`)** | `2.7_80x80_MiniFASNetV2.onnx` (1.67 MB)<br>`4_0_0_80x80_MiniFASNetV1SE.onnx` (1.67 MB) | **Apache 2.0** (`minivision-ai/Silent-Face-Anti-Spoofing`) | **Solo señal pasiva de un cuadro y telemetría.** Sin certificación ISO/IEC 30107-3 ni iBeta L1/L2. **Nunca** reemplaza la prueba de vida KYC de Didit. Requiere aviso y `NOTICE` Apache 2.0 (incluido en `face-vision/NOTICE`). |

---

## 3. Verificación de integridad SHA-256 de pesos ONNX aprobados

Los pesos se hornean en la imagen Docker en tiempo de build (o se verifican antes de correr evaluación offline) contra estos hashes SHA-256 verificados el `2026-12-29`. En producción el contenedor **no** tiene salida a internet ni depende de CDNs externos.

| Archivo ONNX | Tamaño (bytes) | SHA-256 verificado | Fuente primaria |
|---|---:|---|---|
| `facenet512_weights.onnx` | `93,956,456` | `a7a4fbcc6af3175f5c4e91de0b92b4fa387e0e9f141efd59616337220363da33` | `github.com/serengil/deepface_models` `v1.0` |
| `ghostfacenet_v1.onnx` | `17,446,081` | `77a2c233c29bf2cc99048c50ee8fab018c8dd9db2d0d1331a595a72668bf623d` | `github.com/serengil/deepface_models` `v1.0` |
| `face_recognition_sface_2021dec.onnx` | `38,696,353` | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` | `github.com/opencv/opencv_zoo` |
| `face_detection_yunet_2023mar.onnx` | `232,589` | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` | `github.com/opencv/opencv_zoo` |
| `mtcnn_pnet.onnx` | `33,109` | `42a5c55d6c2e68eb8ed985a1bea22eb792eaa70b0d7d4ee52e6d86c6a829142c` | `github.com/serengil/deepface_models` `v1.0` |
| `mtcnn_rnet.onnx` | `404,172` | `d2061ff57a3316c1d7e3aa62b8830960842c7580467b72feed0001cec7224e26` | `github.com/serengil/deepface_models` `v1.0` |
| `mtcnn_onet.onnx` | `1,560,442` | `68016fb0efd83db25080981d57c08dad50f8d451f8c2273a11307069a1721b50` | `github.com/serengil/deepface_models` `v1.0` |
| `2.7_80x80_MiniFASNetV2.onnx` | `1,746,407` | `2e0b0bdcdaf2ed0e8ceae7a8588a8b029c0f1bf2b15876eee942b68ce51bbb29` | `github.com/serengil/deepface_models` `v1.0` |
| `4_0_0_80x80_MiniFASNetV1SE.onnx` | `1,745,918` | `1e2645be6e42759714f19ee23641366cf3d86cba5f169964880894a1fc188275` | `github.com/serengil/deepface_models` `v1.0` |

> **Nota sobre datos de entrenamiento (debida diligencia legal):** Algunos modelos con código MIT (como `Facenet512` entrenado en VGGFace2/CASIA-WebFace o `GhostFaceNet` entrenado en MS1MV2/MS1MV3) utilizan datasets académicos con restricciones sobre redistribución del dataset original. Aunque los pesos publicados bajo MIT/Apache 2.0 son ampliamente usados en la industria, **validar con abogado de propiedad intelectual** antes de escalar comercialmente y conservar este registro actualizado.

---

## 4. Atribución Apache 2.0 y política de actualización auditable

1. **Atribución obligatoria:** El archivo [`face-vision/NOTICE`](../face-vision/NOTICE) incluye los avisos de licencia Apache 2.0 (`SFace`, `MiniFASNet` / Minivision, `OpenCV`) y MIT (`DeepFace`, `ONNX Runtime`, `FaceNet`, `GhostFaceNets`, `YuNet`, `MTCNN`) y debe copiarse dentro de la imagen Docker del servicio en `/app/NOTICE`.
2. **Cambio de modelo o versión:**
   - Toda decisión guardada registra `model`, `detector`, `distance_metric`, `threshold_auto`, `threshold_reject`, `distance` y `service_version`.
   - Una decisión tomada con el modelo `v1` **jamás** se reinterpreta con umbrales del modelo `v2`, ni se comparan embeddings de modelos o dimensiones distintas.
   - Todo cambio de `deepface`, `onnxruntime`, modelo, detector o umbral exige: (a) actualizar `requirements*.txt` y esta tabla con los nuevos SHA-256, (b) re-correr el banco offline (`face-vision/eval/benchmark_kyc.py`) y publicar nuevo informe versionado (`docs/EVALUACION_DEEPFACE_KYC_vN.md`), y (c) volver a validar en modo `shadow` antes de `enforce`.
