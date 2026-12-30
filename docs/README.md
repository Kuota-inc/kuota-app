# Documentación de Kuota (`v5.25.0`)

| Documento | Para qué sirve |
|---|---|
| [ARQUITECTURA.md](ARQUITECTURA.md) | Arquitectura general del ecosistema Kuota: Backend 100 % Rust (`kuota-rs`), paridad Express/Vercel, PostgreSQL, app Android JNI y reglas de dinero. |
| [ARQUITECTURA_AGENTIC_COMMERCE.md](ARQUITECTURA_AGENTIC_COMMERCE.md) | Protocolos Agentic Commerce (UCP, MCP OAuth 2.1, AP2) y sandbox embebible. |
| [DESIGN.md](DESIGN.md) | Sistema de diseño oficial (paleta, tipografía Plus Jakarta Sans + Inter, radios, espaciado y tema claro único). |
| [DESPLIEGUE.md](DESPLIEGUE.md) | Despliegue en Railway (Rust), Vercel Fluid Compute, `kuota-face-worker`, APK/AAB firmado y checklist antes de mover dinero real. |
| [GO_LIVE_5000_COMERCIOS_RUNBOOK.md](GO_LIVE_5000_COMERCIOS_RUNBOOK.md) | Runbook de capacidad, Redis/PgBouncer y Go-Live para 5,000+ comercios / 10K concurrencia. |
| [KYC_FACE_WORKER_CALIBRACION_Y_DESPLIEGUE.md](KYC_FACE_WORKER_CALIBRACION_Y_DESPLIEGUE.md) | Calibración FAR/FRR (`eval_far_frr`) y despliegue del microservicio facial en Rust (`kuota-face-worker`). |
| [SOP_VERIFICACION_FACIAL_ZONA_GRIS.md](SOP_VERIFICACION_FACIAL_ZONA_GRIS.md) | Procedimiento operativo de revisión manual KYC en zona gris (SLA ≤ 24 h hábiles) y monitoreo sin PII. |
| [EVALUACION_DEEPFACE_KYC_v1.md](EVALUACION_DEEPFACE_KYC_v1.md) | Metodología de evaluación offline y métricas FAR/FRR del verificador facial KYC. |
| [LICENCIAS_MODELOS.md](LICENCIAS_MODELOS.md) | Matriz de licencias de modelos ONNX (`YuNet` MIT, `AuraFace-v1 / SFace` Apache 2.0) y dependencias. |
| [SEGURIDAD.md](SEGURIDAD.md) | Documentación técnica de ciberseguridad (modelo de amenazas y controles). |
| [SEGURIDAD-PAYMENTS.md](SEGURIDAD-PAYMENTS.md) | Controles de Kuota Payments punto por punto frente al plan de seguridad. |
| [CUMPLIMIENTO-REGULATORIO.md](CUMPLIMIENTO-REGULATORIO.md) | Informe de cumplimiento regulatorio en Perú (BCRP 0026-2026, SBS, UIF, Ley 29733). |
| [ANPD_RNPDP_EXPEDIENTE_KUOTA.md](ANPD_RNPDP_EXPEDIENTE_KUOTA.md) | Expediente de inscripción de bancos de datos y flujo transfronterizo ante ANPD RNPDP. |
| [LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md](LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md) | Checklist legal de tratamiento biométrico bajo la Ley 29733 y DS 016-2024-JUS. |
| [INDECOPI_SOP_LIBRO_RECLAMACIONES.md](INDECOPI_SOP_LIBRO_RECLAMACIONES.md) | SOP de operación del Libro de Reclamaciones Virtual conforme a INDECOPI. |
| [07-arquitectura-backend-logica-completa.md](07-arquitectura-backend-logica-completa.md) | Referencia detallada de lógica de negocio y flujos del backend. |
| [BACKEND-GCP.md](BACKEND-GCP.md) | Alternativa de despliegue en Google Cloud (Cloud Run + Cloud SQL). |
| [ESPECIFICACION_SISTEMA_KUOTA_LINEAR.md](ESPECIFICACION_SISTEMA_KUOTA_LINEAR.md) | Especificación original del sistema sincronizada con Linear. |
| [auditoria-archify/](auditoria-archify/) | Portal técnico de auditoría continua Archify (`auditoria-archify.vercel.app`, PIN server-side). |
| [diseno/](diseno/) | Material de diseño: exportaciones de Stitch, capturas de pantalla y marca original. |
| [archivo/](archivo/) | Versiones antiguas conservadas como referencia histórica. |

Fuera de este índice:

- [../README.md](../README.md): presentación del ecosistema y primeros pasos.
- [../kuota-rs/README.md](../kuota-rs/README.md): arquitectura y comandos del workspace 100 % Rust.
- [../CONTRIBUTING.md](../CONTRIBUTING.md): cómo trabajar en el repositorio.
- [../SECURITY.md](../SECURITY.md): cómo reportar una vulnerabilidad.
- [../CHANGELOG.md](../CHANGELOG.md): historial de cambios hasta `v5.25.0`.
- [../features-tracker.json](../features-tracker.json): catálogo JSON de funcionalidades para Sales CRM.
- [../security-tests/README.md](../security-tests/README.md): batería de ataques y auditoría del APK.
- [../releases/README.md](../releases/README.md): binarios APK/AAB firmados y huellas SHA-256.

`docs/gtm/` es material comercial interno: está en `.gitignore` y **no debe subirse** (el repositorio es público).
