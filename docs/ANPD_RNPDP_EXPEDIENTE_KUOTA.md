# Expediente de Inscripción — Registro Nacional de Protección de Datos Personales (RNPDP · ANPD Perú)

> **Marco legal:** Ley N.° 29733 (Ley de Protección de Datos Personales) y su Reglamento aprobado por **D.S. N.° 016-2024-JUS** (vigente desde el 30 de marzo de 2025).
> **Canal oficial de presentación:** Mesa de Partes Digital del Ministerio de Justicia y Derechos Humanos (`https://sgd.minjus.gob.pe/sgd-virtual/`) o portal RNPDP (`https://www.gob.pe/anpd`).
> **Instrucción:** Reemplazar únicamente los campos marcados entre `<...>` con los datos registrales finales de la partida SUNARP de Kuota S.A.C. y adjuntar copia de Ficha RUC y vigencia de poder.

---

## 1. Datos del Titular de los Bancos de Datos Personales

| Campo oficial (Formulario RNPDP) | Valor listo para llenar |
|---|---|
| **Razón Social / Denominación** | `<KUOTA PERÚ S.A.C. / razón social exacta en SUNARP>` |
| **RUC** | `<20XXXXXXXXX>` |
| **Domicilio fiscal** | `<Dirección exacta registrada en SUNAT, Lima, Perú>` |
| **Representante Legal** | `<Nombre completo + DNI del Gerente General>` |
| **Correo de contacto / Derechos ARCO** | `privacidad@kuota.pro` / `avisos@kuota.pro` |
| **Sitio web y Política de Privacidad** | `https://kuota.pro` · `https://kuota.pro/legal/privacidad` |
| **Oficial de Datos Personales (ODP — D.S. 016-2024-JUS)** | `<Designar persona responsable / correo odp@kuota.pro>` |

---

## 2. Declaración de los 5 Bancos de Datos Personales (Inscripción · Alineados a `BD-KUOTA-01..05`)

### Banco 1 (`BD-KUOTA-01`): `COMERCIOS Y USUARIOS DE CAJA KUOTA`
- **Tipo:** Automatizado (nube, base de datos relacional PostgreSQL cifrada en tránsito TLS 1.3 y en reposo AES-256).
- **Finalidad:** Registro, validación de identidad (RENIEC/SUNAT), habilitación de cobros digitales (Yape/Plin/QR/links de pago vía 360 Pay), gestión de catálogo comercial, emisión de comprobantes/boletas electrónicas y soporte operativo.
- **Categorías de datos tratados:**
  - *Identificativos:* Nombres y apellidos, DNI / Carnet de Extranjería, número celular, correo electrónico, fotografía de perfil opcional.
  - *Comerciales y tributarios:* RUC, razón social, dirección fiscal/comercial, rubro, catálogo de productos, historial de ventas y cierres de caja.
  - *Financieros:* Banco y Código de Cuenta Interbancario (CCI) para liquidación de abonos; puntaje comercial interno.
- **Consentimiento:** Recabado de forma previa, libre, expresa, inequívoca e informada en el registro del aplicativo móvil y web, con registro inmutable de fecha/hora, versión de política y huella de consentimiento (`public.legal_consents`, migraciones `0061`, `0066` y `0068`). Para verificación facial biométrica se exige una **casilla separada y desmarcada por defecto** (Ley N.° 29733 art. 13.5–6 y D.S. N.° 016-2024-JUS art. 8–9). **[Validar texto final y obligación de Oficial de Datos Personales art. 37 con abogado antes de activar `KUOTA_LOCAL_FACE_MATCH_MODE=SHADOW|PREFILTER`; ver [`docs/LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md`](LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md).]**
- **Plazo de conservación:** Durante la relación contractual y hasta por 5 años posteriores para obligaciones tributarias/contables y prevención de fraude (o eliminación inmediata previa solicitud ARCO cuando no exista obligación legal de retención).

### Banco 2 (`BD-KUOTA-02`): `COMPRADORES KUOTA AGENTIC COMMERCE`
- **Tipo:** Automatizado (nube).
- **Finalidad:** Permitir a consumidores explorar la red de comercios Kuota, fijar límites personales de gasto, generar órdenes de pedido/pago mediante chat o agentes IA (MCP/UCP) y recibir notificaciones de estado de compra.
- **Categorías de datos tratados:** Nombres, teléfono celular, correo electrónico opcional, dirección de entrega, historial de pedidos, límites de gasto y preferencias declaradas.
- **Plazo de conservación:** Mientras la cuenta permanezca activa o hasta solicitud de supresión ARCO (+ 5 años bloqueados sobre comprobantes de pago).

### Banco 3 (`BD-KUOTA-03`): `VERIFICACIÓN BIOMÉTRICA E IDENTIDAD (KYC)`
- **Tipo:** Automatizado (nube, con tratamiento biométrico delegado por encargo en **Didit Identity**).
- **Finalidad:** Verificación fehaciente de identidad (DNI/CE + prueba de vida 3D), prevención de suplantación (`DNI_MISMATCH`) y habilitación de Nivel Ampliado de cobros.
- **Categorías de datos tratados y minimización estricta:**
  - *En Didit Identity (encargado):* validación documental de DNI/CE, prueba de vida 3D y cotejo facial 1:1 bajo estándares GDPR/ISO 27001.
  - *En bases propias de Kuota:* **NO se almacenan fotos de DNI, selfies ni plantillas/embeddings biométricos.** Si se activa la bandera opcional de pre-filtro facial en memoria RAM (`kuota-face-worker` 100 % Rust en Railway privado, apagado por defecto), las fotos y vectores se liberan antes de responder HTTP y Kuota conserva únicamente el estado (`IN_PROGRESS`/`IN_REVIEW`/`APPROVED`/`REJECTED`), referencia de sesión, resultado RENIEC/SUNAT, metadatos no biométricos de evaluación (`public.kyc_face_evaluations`, migración `0069`, retención máx. 180 días) y hashes HMAC-SHA256 no reversibles (`public.kyc_requests`, migraciones `0005` y `0068`).
- **Consentimiento (Art. 13.6 Ley N.° 29733 — datos sensibles):** Consentimiento **expreso, previo e independiente** (casilla desmarcada por defecto) antes de iniciar captura o redirigir a Didit, registrado en `public.legal_consents.biometric_kyc_accepted`.
- **Plazo de conservación:** Vigencia de la relación contractual + 5 años bloqueados para auditoría antifraude.

### Banco 4 (`BD-KUOTA-04`): `LIBRO DE RECLAMACIONES VIRTUAL Y SOLICITUDES ARCO`
- **Tipo:** Automatizado (nube).
- **Finalidad:** Atención obligatoria de quejas y reclamos de consumidores conforme al Código de Protección y Defensa del Consumidor (Ley N.° 29571 y Ley N.° 31435, máx. 15 días hábiles) y solicitudes ARCO (Ley N.° 29733, cancelación máx. 10 días hábiles).
- **Categorías de datos tratados:** Nombres completos, tipo y número de documento (DNI/CE/RUC), teléfono, correo electrónico, domicilio, detalle del reclamo/queja o solicitud ARCO y respuesta emitida.
- **Plazo de conservación:** Mínimo 2 años desde la fecha de registro (obligación legal Indecopi).

### Banco 5 (`BD-KUOTA-05`): `PROSPECTOS COMERCIALES Y ALIADOS KUOTA`
- **Tipo:** Automatizado (nube).
- **Finalidad:** Contacto comercial solicitado por emprendedores/MYPES desde `kuota.pro` y canales de demostración para activación comercial y seguimiento (comunicaciones promocionales solo con opt-in separado).
- **Categorías de datos tratados:** Nombre, teléfono/WhatsApp, correo electrónico, nombre de negocio y rubro.
- **Plazo de conservación:** Hasta 24 meses sin interacción o revocatoria inmediata del consentimiento.

---

## 3. Comunicación de Flujo Transfronterizo de Datos Personales (Art. 26 D.S. 016-2024-JUS)

| Encargado de tratamiento (Subprocesador) | País de destino | Nivel / Garantías | Bancos aplicables | Finalidad estricta |
|---|---|---|---|---|
| **Railway Corp.** | Estados Unidos (`iad` / Virginia) | SOC 2 Type II, cifrado TLS 1.3 + AES-256 + DPA obligatorio previo a activar worker facial | Bancos 1, 2, 3, 4, 5 | Ejecución del servidor API principal 100 % Rust (`kuota-server`), base de datos **PostgreSQL 18 gestionada** (sin imágenes ni plantillas biométricas), almacenamiento S3 (`kuota-media`), servicio privado opcional `kuota-face-worker` (solo RAM, sin disco ni internet), webhooks firmados y SSE |
| **Vercel Inc.** | Estados Unidos (`us-east-1`) | SOC 2 Type II, ISO 27001, DPA + SCCs | Bancos 1, 2, 4, 5 | Alojamiento de portales web (`kuota.pro`, Kuota Studio) y distribución HTTPS |
| **Upstash Inc.** *(opcional/legacy)* | Estados Unidos (`us-east-1`) | SOC 2 Type II, TLS, TTL efímero (segundos) | Bancos 1, 2 | Rate limiting distribuido y difusión de eventos sin PII sensible (si se habilita en despliegue serverless) |
| **Cloudflare Inc. (R2)** *(opcional/legacy)* | Global / EE. UU. | ISO 27001, SOC 2 Type II, cifrado en reposo | Bancos 1, 2 | Respaldo/CDN de fotografías de catálogo y comprobantes comerciales (catálogo principal en Railway Bucket `kuota-media`) |
| **Google LLC (Cloud / Gemini / Firebase)** | Estados Unidos | ISO 27001, SOC 2/3, DPA Cloud (sin entrenamiento con PII) | Bancos 1, 2, 3 | OCR efímero de documentos/vouchers, Kuota Lens, Play Integrity y notificaciones push FCM |
| **Didit Technologies (Didit Identity)** | Unión Europea / EE. UU. | Estándar GDPR / ISO 27001, webhooks HMAC-SHA256 | Banco 3 | Verificación biométrica de identidad (KYC: documento + prueba de vida 3D + cotejo facial) |
| **Meta Platforms Inc. / Twilio Inc.** | Estados Unidos | SOC 2 Type II, ISO 27001, DPA | Bancos 1, 2 | Entrega de códigos OTP y notificaciones WhatsApp/SMS |
| **Resend Inc.** | Estados Unidos | SOC 2 Type II, TLS | Bancos 1, 4 | Envío de constancias del Libro de Reclamaciones y correos transaccionales |
| **Functional Software Inc. (Sentry)** | Estados Unidos | SOC 2 Type II, redacción automática de PII/CCI/tokens | Bancos 1, 2, 3 | Telemetría técnica de errores de servidor |

---

## 4. Medidas de Seguridad Técnicas y Organizativas (Declaración Jurada RNPDP)
1. **Aislamiento y privilegio mínimo:** Esquema `payments` separado del núcleo `public` con roles de base de datos dedicados (`kuota_core_rw` y `kuota_payments_rw`) y control de doble autorización administrativa (Cuatro Ojos).
2. **Cifrado:** TLS 1.3 en tránsito (HSTS estricto), contraseñas/PIN con scrypt + pimienta criptográfica (`KUOTA_PIN_PEPPER`), secretos de integraciones cifrados en reposo con **AES-256-GCM** (`encryptSecret`).
3. **Trazabilidad inmutable:** Bitácora WORM (`payments.audit_log`) encadenada por SHA-256 + HMAC-SHA256 con triggers de bloqueo contra `UPDATE`/`DELETE` y anclajes periódicos.
4. **Derechos ARCO automatizados:** Flujo de eliminación de cuenta y exportación/rectificación disponible en la app (`DELETE /api/v1/merchants/me/account`) y canal `privacidad@kuota.pro` con respuesta dentro de los plazos legales (acceso: 20 días hábiles; rectificación/cancelación/oposición: 10 días hábiles).
5. **Notificación de incidentes de seguridad (D.S. 016-2024-JUS):** Procedimiento de alerta inmediata vía Sentry + Webhook Ops y notificación a la ANPD dentro de las **48 horas** de conocido un incidente que afecte datos personales. Para incidentes biométricos, revocatoria ARCO (`DELETE /api/v1/merchants/me/biometric-consent`) y monitoreo de deriva, ver [`docs/SOP_VERIFICACION_FACIAL_ZONA_GRIS.md`](SOP_VERIFICACION_FACIAL_ZONA_GRIS.md).
