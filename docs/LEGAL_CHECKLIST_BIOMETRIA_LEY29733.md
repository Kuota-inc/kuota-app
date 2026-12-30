# Expediente Legal y Checklist de Cierre · Biometría Facial KYC (Ley N.° 29733 y D.S. N.° 016-2024-JUS)

> **AVISO IMPORTANTE:** Este documento es un **borrador técnico de requisitos y textos propuestos** preparado por Ingeniería. **No constituye asesoría legal.** Todo punto marcado como `[VALIDAR ABOGADO]` requiere revisión y visto bueno expreso de asesoría legal peruana antes de encender `FACE_MATCH_ENABLED=1` en producción.

---

## 1. Arquitectura de producción verificada (hechos reales del despliegue)

Verificado directamente contra Railway (`courageous-bravery` · entorno `production`) el `2026-12-30`:
- **Servidor principal en producción:** `kuota-app` (`https://app.kuota.pro` y `https://kuota-app-production.up.railway.app`) corre el binario **100 % Rust** (`Dockerfile.kuota-rust` → `/usr/local/bin/kuota-server`) en **Railway región `iad` (US-East Virginia, EE. UU.)**.
- **Base de datos principal:** `Postgres` (`postgres-ssl:18`) en **Railway región `iad` (EE. UU.)**.
- **Proveedor KYC primario activo:** **Didit v3** (`DIDIT_API_KEY`, `DIDIT_WORKFLOW_ID`, `DIDIT_WEBHOOK_SECRET` configurados).
- **Servicio de segunda opinión facial (`kuota-face-vision`):** Contenedor Docker Python/ONNX independiente, sin base de datos, sin disco persistente (`--read-only`), sin salida a internet en runtime y apagado por defecto (`FACE_MATCH_ENABLED=0`).
  - **Consecuencia legal explícita:** Si `kuota-face-vision` corre en Railway `iad` (EE. UU.) —o en cualquier región fuera del Perú como `southamerica-east1` (São Paulo, Brasil)— constituye **flujo transfronterizo de datos sensibles biométricos** que debe estar declarado en la Política de Privacidad y comunicado a la ANPD/RNPDP.

---

## 2. Borrador de Consentimiento Escrito para Verificación Facial Biométrica (Producción KYC)

> Base normativa: Ley N.° 29733 art. 2.5 (datos sensibles biométricos), art. 13.5–6 (consentimiento previo, informado, expreso, inequívoco, por escrito y revocable) y Reglamento D.S. N.° 016-2024-JUS art. 8 (modalidad electrónica que garantice manifestación de voluntad) y art. 9 (carga de la prueba).

**Texto exacto sugerido para la casilla separada y desmarcada por defecto en `ProfileKycModal.tsx` (`[VALIDAR ABOGADO]`):**

> *"Autorizo de manera libre, previa, expresa, inequívoca y por escrito (modalidad electrónica, art. 8 del D.S. N.° 016-2024-JUS) a Kuota a realizar una comparación facial biométrica 1:1 entre mi fotografía selfie y la fotografía de mi documento de identidad (DNI o CE) con la única finalidad de verificar mi identidad y prevenir suplantación en mi cuenta comercial. Entiendo que: (i) mis imágenes se procesan temporalmente en memoria RAM por pocos segundos en el servicio independiente `kuota-face-vision` (infraestructura cloud cifrada en EE. UU. / Sudamérica, flujo transfronterizo declarado) y **no se guardan en disco, base de datos ni registros**; (ii) Kuota **no almacena plantillas biométricas** y solo conserva evidencia técnica no biométrica del resultado; y (iii) puedo revocar este consentimiento en cualquier momento desde Mi cuenta o vía `privacidad@kuota.pro` sin afectar la licitud de las verificaciones ya concluidas."*

**Evidencia técnica que Kuota guarda para cumplir el art. 9 (carga de la prueba):**
- Tabla `legal_consents` (migración `0066_face_match.sql`): `id`, `actor_type`, `actor_id`, `biometric_face_accepted = TRUE`, `biometric_consent_version`, `biometric_text_sha256` (hash SHA-256 del texto exacto aceptado), `ip_hash`, `created_at`, `biometric_revoked_at`.
- Evento inmutable en bitácora WORM (`audit_log`) al otorgar y al revocar (`BIOMETRIC_CONSENT_REVOKED`).

---

## 3. Borrador de Consentimiento para Voluntarios de Evaluación Offline (Fase 1–2, Fuera de Git)

Para recolectar la muestra peruana mínima (≥ 300 pares genuinos) y calibrar umbrales antes de producción (`[VALIDAR ABOGADO]`):

> *"Declaro ser mayor de 18 años y autorizar voluntaria, expresa y gratuitamente a Kuota el uso temporal de una fotografía de mi rostro (selfie) y una fotografía del anverso de mi DNI exclusivamente para evaluar y calibrar el algoritmo interno de verificación facial contra fraude (proyecto DeepFace KYC). Entiendo que: (a) mis fotografías se almacenarán cifradas fuera de internet y fuera del código fuente durante un plazo máximo de **30 días calendario** y serán destruidas de forma irreversible al concluir la medición (constancia de borrado emitida); (b) mis datos no se compartirán con terceros no declarados ni se usarán para entrenar modelos públicos; (c) el informe de resultados contendrá únicamente métricas estadísticas agregadas (FAR/FRR) sin imágenes ni datos personales; y (d) puedo retirar mi consentimiento y exigir la eliminación inmediata antes del cierre escribiendo a `privacidad@kuota.pro`."*

---

## 4. Checklist de Cierre Legal Pre-Activación (`FACE_MATCH_ENABLED=1`)

| # | Requisito legal / regulatorio | Estado técnico en repo | Dueño | Estado legal |
|---|---|---|---|---|
| 1 | Aviso de privacidad actualizado en web (`/legal/privacidad`, `/landing/privacidad`) y app (`LegalDocumentModal.tsx`) declarando `kuota-face-vision`, minimización y revocatoria ARCO | **Implementado** en Express, Rust y React | Ingeniería + Legal | `[VALIDAR ABOGADO]` |
| 2 | Casilla separada y desmarcada por defecto + prueba de consentimiento (`legal_consents.biometric_text_sha256`) | **Implementado** en `ProfileKycModal.tsx`, Express y Rust | Ingeniería + Legal | `[VALIDAR ABOGADO]` |
| 3 | Revocatoria directa de consentimiento biométrico (`DELETE /api/v1/merchants/me/biometric-consent`) + integración con cierre de cuenta ARCO | **Implementado y probado** en Express y Rust | Ingeniería | Cumplido técnicamente |
| 4 | Contrato de encargo de tratamiento (DPA) firmado con **Railway Corp.** (o GCP/Render si cambia el host de `kuota-face-vision`) cubriendo datos sensibles y flujo transfronterizo | Pendiente firma contractual | Fundador / Legal | `[PENDIENTE FIRMA DPA]` |
| 5 | Actualización formal ante ANPDP (MINJUSDH) del **RNPDP** (`BD-KUOTA-03` y comunicación de flujo transfronterizo hacia Railway `iad` / GCP `southamerica-east1`) | Expediente borrador actualizado en [ANPD_RNPDP_EXPEDIENTE_KUOTA.md](ANPD_RNPDP_EXPEDIENTE_KUOTA.md) | Legal | `[PENDIENTE TRÁMITE ANPD]` |
| 6 | Confirmación del plazo legal de conservación de evidencia técnica KYC (`face_verifications`, sin imágenes ni plantillas) frente a normativa PLAFT/UIF/tributaria | Actualmente sin borrado automático; `face_usage_log` se purga cada 30 días | Legal / Cumplimiento | `[VALIDAR ABOGADO]` |
| 7 | Evaluación de obligación de designar **Oficial de Datos Personales (ODP)** según art. 37 del D.S. N.° 016-2024-JUS (tratamiento de datos sensibles a gran escala / plazos progresivos por volumen de ingresos anuales en UIT) | Documentado | Legal | `[VALIDAR ABOGADO]` |
| 8 | Revisión contractual con **Didit** sobre conservación de `decision_summary_json.face_match.score` para evaluación comparativa de Fase 2 | Uso actual ya guarda `decision_summary_json` | Fundador / Legal | `[CONFIRMAR CONTRATO DIDIT]` |
| 9 | Debida diligencia de propiedad intelectual de pesos ONNX (`Facenet512` MIT, `GhostFaceNet` MIT, `SFace` Apache 2.0, `yunet` MIT, `FasNet` Apache 2.0 + `NOTICE`) y datasets de entrenamiento | Inventario y SHA-256 en [LICENCIAS_MODELOS.md](LICENCIAS_MODELOS.md) | Legal IP | `[VALIDAR ABOGADO IP]` |
| 10 | Protocolo de notificación de brechas biométricas a ANPD y CNSD en ≤ 48 h | SOP escrito en [SOP_VERIFICACION_FACIAL_ZONA_GRIS.md](SOP_VERIFICACION_FACIAL_ZONA_GRIS.md) | Operaciones + DPO | `[VALIDAR ABOGADO]` |
