# Third-Party Notices — `kuota-face-worker`

Este microservicio utiliza únicamente modelos y runtimes con licencias permisivas compatibles con uso comercial.
Se excluyen expresamente los pesos preentrenados no comerciales de InsightFace (`buffalo_*`, `antelopev2`) y los pesos oficiales de AdaFace.

## 1. YuNet Face Detector (`face_detection_yunet_2023mar.onnx`)
- **Origen:** OpenCV Model Zoo (`opencv/opencv_zoo` · `ShiqiYu/libfacedetection`)
- **Licencia:** MIT License
- **Uso:** Detección facial y extracción de 5 landmarks faciales.

## 2. AuraFace-v1 (`glintr100.onnx`, extractor principal)
- **Origen:** fal.ai (`fal/AuraFace-v1`, Hugging Face)
- **Licencia:** Apache License 2.0 (código y pesos preentrenados)
- **Uso:** Extracción de embeddings faciales L2-normalizados (512-d) en memoria RAM efímera.

## 3. SFace (`face_recognition_sface_2021dec.onnx`, alternativa liviana opcional)
- **Origen:** OpenCV Model Zoo (`opencv/opencv_zoo`)
- **Licencia:** Apache License 2.0
- **Uso:** Extractor alternativo de embeddings faciales 128-d para contenedores de baja RAM.

## 4. ONNX Runtime & Crate `ort`
- **Origen:** Microsoft ONNX Runtime (`microsoft/onnxruntime`) y `pykeio/ort`
- **Licencia:** MIT License / Apache License 2.0
- **Uso:** Motor de inferencia CPU ONNX cargado dinámicamente (`load-dynamic`).
