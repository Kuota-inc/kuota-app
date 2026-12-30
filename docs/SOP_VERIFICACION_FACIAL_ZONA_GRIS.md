# SOP Operativo · Verificación Facial KYC, Zona Gris, Deriva e Incidentes Biométricos

> **Ámbito:** Segunda opinión facial 1:1 (`face-vision`, DeepFace ONNX) sobre Didit v3.
> **Vigencia:** Aplica desde la activación de `FACE_MATCH_ENABLED=1` (`FACE_MATCH_MODE=shadow` y luego `enforce`).
> **Principio rector:** Ningún operador ve selfies ni fotos de DNI. Toda decisión manual se basa exclusivamente en evidencia técnica estructurada (Didit + distancias + áreas faciales + versión del modelo) y queda registrada en la bitácora encadenada WORM.

---

## 1. Dueño, SLA y Regla de Zona Gris (Sección 6)

| Parámetro | Definición operativa |
|---|---|
| **Dueño de la cola** | Equipo de **Operaciones y Riesgos (Kuota Office)** — rol `OPS` / `SUPER` (autenticado vía `Authorization: Bearer <KUOTA_ADMIN_TOKEN>` + `X-Admin-Actor` en Express, o `X-Admin-Token` / `Authorization: Bearer` en Rust `kuota-office`). |
| **Plazo máximo (SLA)** | **≤ 24 horas hábiles** desde que el caso entra en `IN_REVIEW`. |
| **Escalamiento por SLA** | Si la cola `IN_REVIEW` supera 18 horas sin atención o no hay operador de guardia (fines de semana/feriados largos), se debe conmutar `FACE_GRAY_ZONE_REVIEW_ENABLED=0` (o mantener `FACE_MATCH_MODE=shadow`) para evitar que comercios genuinos queden retenidos sin respuesta y redirigir a **reintento guiado de selfie**. |
| **Endpoints operativos** | Express: `GET /api/v1/internal/kyc?status=IN_REVIEW` y `POST /api/v1/internal/kyc/:publicId/review` · Rust (`kuota-office`): `POST /api/v1/office/merchants/{merchant_id}/kyc-review`. |
| **Guardia anti-degradación (P0-09)** | Ningún endpoint de revisión ni webhook tardío puede degradar un KYC ya en estado `APPROVED` (el backend responde `409 KYC_ALREADY_APPROVED`). |

---

## 2. Criterio Escrito de Decisión Manual (Sin Imágenes)

El operador revisa el registro técnico devuelto por `GET /api/v1/internal/kyc`:
- Resultado de Didit (`decision_status`, `liveness`, `face_match`, coincidencia DNI/RENIEC).
- Bloque `face_second_opinion`: `decision`, `distance`, `threshold_auto`, `threshold_reject`, `model`, `detector`, `service_version`, `anti_spoof`, `faces`.

### Matriz de decisión y etiquetado obligatorio

Cada resolución **exige** enviar `{ "decision": "approve" | "reject", "label": "GENUINE" | "IMPOSTOR" | "QUALITY_ISSUE" }`. Las etiquetas se guardan en `face_verifications.ops_label` para recalibración trimestral de umbrales (sin guardar imágenes):

| Escenario técnico observado | Acción recomendada | Etiqueta (`ops_label`) | Qué ve el usuario |
|---|---|---|---|
| Didit `Approved` (liveness + documento + DNI RENIEC coinciden) y DeepFace en `GRAY_ZONE` cerca de `threshold_auto` (p. ej. `0.30 < d <= 0.36`), `anti_spoof.selfie_is_real = true`, sin alertas de riesgo | `approve` | `GENUINE` | Nivel Ampliado habilitado normalmente. |
| Didit `Approved`, pero DeepFace `NO_MATCH` (`d >= threshold_reject`) con `faces.document` demasiado pequeña (`w < 40` o `h < 40`) o fallo de iluminación reportado | `reject` (permitir reintento guiado) | `QUALITY_ISSUE` | *"Tu verificación no pudo completarse por calidad de imagen. Intenta nuevamente con buena luz frontal."* |
| Didit `Approved` con score límite o señales de riesgo + DeepFace `NO_MATCH` sólido (`d >= 0.55`) o `anti_spoof.selfie_is_real = false` | `reject` + escalar a Antifraude | `IMPOSTOR` | *"No pudimos validar tu identidad en este intento. Escríbenos por soporte si necesitas ayuda."* |
| Didit `Declined` o `DNI_MISMATCH` | **No aprobar** (Didit manda sobre documento y liveness) | `IMPOSTOR` o `QUALITY_ISSUE` | Mensaje estándar de KYC rechazado. |

> **Prohibido:** Jamás pedir al comercio que envíe selfies o fotos de su DNI por WhatsApp personal ni correo sin canal regulado. Si se requiere nueva verificación, reiniciar flujo oficial de Didit/escáner.

---

## 3. Monitoreo Semanal de Deriva y Puerta de Modo Shadow (Sección 11 y 17)

Todos los lunes a las 09:00 PET, Operaciones/Ingeniería consulta:
- Express: `GET /api/v1/internal/kyc/face-metrics?days=7` (y `days=14` para evaluar la puerta de Fase 4).
- Rust: `GET /api/v1/office/kyc/face-metrics`.

### Puerta obligatoria para pasar de `shadow` a `enforce` (Fase 4 → Fase 5)
No encender `FACE_MATCH_MODE=enforce` hasta cumplir **todos** los criterios:
1. Mínimo **14 días corridos o ≥ 100 verificaciones reales** (`shadow_gate_100_reached: true`).
2. **Tasa de `NO_FACE` + `MULTIPLE_FACES`** (`no_face_rate`) **≤ 8 %**.
3. **Tasa de `FACE_UNAVAILABLE` / timeout** (`unavailable_rate`) **≤ 2 %** y latencia **p95 ≤ 2,000 ms**.
4. **Tasa de `GRAY_ZONE`** (`gray_zone_rate`) manejable dentro del SLA de 24 h (objetivo **≤ 10 %**).
5. Informe actualizado `docs/EVALUACION_DEEPFACE_KYC_v2.md` con FAR/FRR e intervalos Wilson 95 % sobre muestra peruana consentida y comparación pareada contra `didit.face_match.score`.

### Alertas de deriva semanal (en producción)
Disparar investigación técnica cuando cualquiera de estas métricas varíe semana a semana:
- `distance_percentiles.p50` se desplaza más de **±0.05** respecto a la línea base de la versión activa.
- `gray_zone_rate` sube más de **+5 puntos porcentuales** o supera **15 %**.
- `no_face_rate` supera **10 %** (posible regresión en compresión de cámara en modelo Android nuevo o rotación EXIF).
- `unavailable_rate` supera **3 %** (revisar RAM/CPU del contenedor `face-vision` en Railway/Render).

---

## 4. Protocolo de Muestra de Calibración Peruana (Fase 1–2, Fuera de Git)

Antes de calibrar umbrales de producción:
1. Recolectar voluntariamente **≥ 300 pares genuinos** (selfie + foto de DNI azul/electrónico real) y formar **≥ 1,000 pares impostores** (ideal ≥ 10,000 pares cruzados si se busca acotar FAR ≤ 0.1 % con Wilson IC 95 % estrecho), con consentimiento escrito específico para evaluación biométrica (Ley 29733).
2. Estratificar por edad, sexo, uso de lentes, tono de piel, DNI azul vs. DNIe y calidad de luz.
3. **Nunca** subir imágenes ni `manifest.csv` al repositorio ni a CI; almacenarlos en volumen cifrado temporal con fecha de destrucción documentada.
4. Ejecutar el evaluador offline en dos particiones separadas (**calibración vs. evaluación**, Regla 19.12 — nunca calibrar y reportar sobre los mismos pares):
   ```bash
   python -m eval.benchmark_kyc \
     --manifest /ruta-cifrada/eval_split.csv \
     --models Facenet512 GhostFaceNet SFace \
     --detectors yunet mtcnn \
     --target-far 0.001 \
     --out-md docs/EVALUACION_DEEPFACE_KYC_v2.md
   ```
5. Destruir las imágenes crudas tras generar el informe agregado (solo métricas e intervalos, cero fotos ni DNI).

---

## 5. Derechos ARCO, Revocatoria Biométrica y Retención (Sección 9)

- **Imágenes (DNI y selfie):** Retención `0 segundos` en disco/BD/logs. Viven únicamente en RAM durante la solicitud HTTP (`≤ 8 s`).
- **Plantillas biométricas (embeddings):** En Arquitectura A 1:1 **no se almacenan plantillas** (`0 filas`). Si en el futuro se habilita deduplicación 1:N, deberá activarse tabla cifrada (`AES-256-GCM` con clave dedicada) + job de expiración automática y borrado al ejercer ARCO.
- **Consentimiento biométrico revocable:**
  - Revocatoria directa sin borrar cuenta: `DELETE /api/v1/merchants/me/biometric-consent` (marca `legal_consents.biometric_revoked_at` y registra `BIOMETRIC_CONSENT_REVOKED` en bitácora WORM sin alterar la trazabilidad histórica de decisiones KYC ya auditadas).
  - Eliminación de cuenta: `POST /api/v1/merchants/me/account/delete` ejecuta automáticamente la revocatoria biométrica junto al cierre de sesiones y llaves biométricas locales.
- **Retención automática de bitácora operativa de topes (`face_usage_log`):** Purgada automáticamente por `runMaintenanceCycle()` (`face_usage_prune`, retención por defecto **30 días**).
- **Retención de `face_verifications` (evidencia técnica sin imágenes):** Plazo de conservación alineado con obligaciones regulatorias KYC/PLAFT (por confirmar por asesoría legal; actualmente no contiene PII directo ni imágenes).

---

## 6. Respuesta a Incidentes de Seguridad Biométrica (Ley 29733 / D.S. 016-2024-JUS)

Un incidente involucrando el servicio `face-vision`, fuga de secreto HMAC, exposición inadvertida de imágenes en logs o acceso no autorizado a `face_verifications` se clasifica automáticamente como **Incidente Crítico con Datos Sensibles**:

1. **Contención inmediata (T + 0 a 15 min — Ingeniería On-Call):**
   - Poner `FACE_MATCH_ENABLED=0` y `FACE_MATCH_MODE=off` en Vercel/Railway (el KYC de Didit sigue operando sin interrupción).
   - Rotar `FACE_VISION_HMAC_SECRET` en backend y contenedor `face-vision`, o detener el servicio contenedor.
   - Ejecutar `GET /api/v1/internal/audit/verify` para confirmar integridad de la bitácora WORM.
2. **Evaluación forense (T + 15 min a 4 h — Seguridad + DPO/ODP):**
   - Determinar alcance exacto: si hubo imágenes en tránsito/memoria expuestas o únicamente metadatos técnicos.
   - Verificar ausencia de payloads base64 en logs de Railway/Render/Vercel y purgar cualquier registro contaminado.
3. **Notificación regulatoria y a titulares (≤ 48 horas — Legal / Oficial de Datos Personales):**
   - **Notificar a la Autoridad Nacional de Protección de Datos Personales (ANPD)** dentro del plazo máximo de **48 horas** desde la toma de conocimiento (art. 26 y disposiciones del D.S. 016-2024-JUS) y, de corresponder, al **Centro Nacional de Seguridad Digital (CNSD)**.
   - **Notificar a los titulares afectados** en lenguaje claro (español de Perú) indicando la naturaleza del incidente, los datos comprometidos y las medidas correctivas adoptadas.
4. **Cierre y post-mortem (≤ 7 días):**
   - Documentar causa raíz, pruebas de regresión y autorización expresa antes de reactivar `FACE_MATCH_ENABLED`.

---

## 7. Rollback de Servicio `face-vision`

Dado que `face-vision` es **100 % sin estado y sin base de datos**:
- **Rollback instantáneo sin riesgo:** cambiar `FACE_MATCH_ENABLED=0` (o `FACE_MATCH_MODE=shadow`) en el backend.
- **Rollback de imagen Docker:** re-desplegar la etiqueta anterior (`face-vision:v1.x.y`) en Railway/Render. No se requiere reversión de migración SQL porque `face_verifications` registra `model`, `detector` y `service_version` por fila y ninguna decisión previa se reinterpreta.
