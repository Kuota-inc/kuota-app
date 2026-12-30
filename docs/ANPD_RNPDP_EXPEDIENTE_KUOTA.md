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

## 2. Declaración de los 4 Bancos de Datos Personales (Inscripción)

### Banco 1: `COMERCIOS AFILIADOS KUOTA`
- **Tipo:** Automatizado (nube, base de datos relacional PostgreSQL cifrada en tránsito TLS y en reposo AES-256).
- **Finalidad:** Registro, validación de identidad (RENIEC/SUNAT/KYC biométrico vía Didit), habilitación de cobros digitales (Yape/Plin/QR/links de pago vía 360 Pay), gestión de catálogo comercial, emisión de comprobantes/boletas electrónicas y soporte operativo.
- **Categorías de datos tratados:**
  - *Identificativos:* Nombres y apellidos, DNI / Carnet de Extranjería, número celular, correo electrónico, fotografía de perfil opcional.
  - *Comerciales y tributarios:* RUC, razón social, dirección fiscal/comercial, rubro, catálogo de productos, historial de ventas y cierres de caja.
  - *Financieros:* Banco y Código de Cuenta Interbancario (CCI) para liquidación de abonos; puntaje comercial interno.
  - *Datos sensibles (verificación KYC):* **No se almacenan imágenes ni plantillas biométricas** en bases propias de Kuota; la verificación de liveness/documento se realiza por encargo en Didit y, cuando la bandera `FACE_MATCH_ENABLED` esté activa (actualmente apagada por defecto), una segunda opinión facial 1:1 en el contenedor independiente `kuota-face-vision` procesa las imágenes exclusivamente en RAM (segundos, sin escritura a disco, sin swap y sin salida a internet) y Kuota conserva únicamente la evidencia técnica no biométrica (`face_verifications`, migración `0066_face_match.sql`: distancia, umbrales, modelo, detector, versión y decisión).
- **Consentimiento:** Recabado de forma previa, libre, expresa, inequívoca e informada en el registro del aplicativo móvil y web, con registro inmutable de fecha/hora, versión de política y huella de consentimiento (`legal_consents`, migraciones `0061_v5_18_legal_consents_rnpdp.sql` y `0066_face_match.sql`). Para verificación facial biométrica se exige una **casilla separada y desmarcada por defecto** (Ley N.° 29733 art. 13.5–6 y D.S. N.° 016-2024-JUS art. 8–9). **[Validar texto final y obligación de Oficial de Datos Personales art. 37 con abogado antes de activar `FACE_MATCH_ENABLED=1`.]**
- **Plazo de conservación:** Durante la relación contractual y hasta por 5 años posteriores para obligaciones tributarias/contables y prevención de fraude (o eliminación inmediata previa solicitud ARCO cuando no exista obligación legal de retención).

### Banco 2: `COMPRADORES Y USUARIOS AGENTIC KUOTA`
- **Tipo:** Automatizado (nube).
- **Finalidad:** Permitir a consumidores explorar la red de comercios Kuota, fijar límites personales de gasto, generar órdenes de pedido/pago mediante chat o agentes IA (MCP/UCP) y recibir notificaciones de estado de compra.
- **Categorías de datos tratados:** Nombres, teléfono celular, correo electrónico opcional, dirección de entrega, historial de pedidos, límites de gasto y preferencias declaradas.
- **Plazo de conservación:** Mientras la cuenta permanezca activa o hasta solicitud de supresión ARCO.

### Banco 3: `LIBRO DE RECLAMACIONES VIRTUAL KUOTA`
- **Tipo:** Automatizado (nube).
- **Finalidad:** Atención obligatoria de quejas y reclamos de consumidores conforme al Código de Protección y Defensa del Consumidor (Ley N.° 29571 y D.S. N.° 011-2011-PCM / D.S. N.° 101-2022-PCM).
- **Categorías de datos tratados:** Nombres completos, tipo y número de documento (DNI/CE), teléfono, correo electrónico, domicilio, detalle del reclamo/queja y respuesta emitida.
- **Plazo de conservación:** Mínimo 2 años desde la fecha de registro (obligación legal Indecopi).

### Banco 4: `PROSPECTOS COMERCIALES Y LEADS KUOTA`
- **Tipo:** Automatizado (nube).
- **Finalidad:** Contacto comercial solicitado por emprendedores/MYPES desde `kuota.pro` y canales de demostración para activación comercial y seguimiento.
- **Categorías de datos tratados:** Nombre, teléfono/WhatsApp, correo electrónico, nombre de negocio y rubro.
- **Plazo de conservación:** Hasta 24 meses o revocatoria inmediata del consentimiento.

---

## 3. Comunicación de Flujo Transfronterizo de Datos Personales (Art. 26 D.S. 016-2024-JUS)

| Encargado de tratamiento (Subprocesador) | País de destino | Nivel / Garantías | Bancos aplicables | Finalidad estricta |
|---|---|---|---|---|
| **Vercel Inc.** | Estados Unidos (`us-east-1`) | SOC 2 Type II, ISO 27001, DPA + SCCs | Bancos 1, 2, 3, 4 | Alojamiento de API backend, aplicaciones web y blobs temporales |
| **Neon Inc. / AWS** | Estados Unidos (`us-east-1`) | SOC 2 Type II, ISO 27001, cifrado TLS + AES-256 | Bancos 1, 2, 3, 4 | Base de datos PostgreSQL transaccional gestionada |
| **Upstash Inc.** | Estados Unidos (`us-east-1`) | SOC 2 Type II, TLS, TTL efímero (segundos) | Bancos 1, 2 | Rate limiting distribuido y difusión de eventos sin PII sensible |
| **Cloudflare Inc. (R2)** | Global / EE. UU. | ISO 27001, SOC 2 Type II, cifrado en reposo | Bancos 1, 2 | Almacenamiento de fotografías de catálogo y comprobantes |
| **Google LLC (Cloud / Gemini / Firebase)** | Estados Unidos | ISO 27001, SOC 2/3, DPA Cloud | Bancos 1, 2 | OCR de documentos/vouchers, Kuota Lens y notificaciones push FCM |
| **Didit Technologies** | Unión Europea / EE. UU. | Estándar GDPR / ISO 27001 | Banco 1 | Verificación biométrica de identidad (KYC) y recuperación segura de PIN |
| **Railway Corp. (`kuota-app` y `kuota-face-vision` condicional a `FACE_MATCH_ENABLED=1`)** | Estados Unidos (`us-east` · `iad`, verificado en producción) o Brasil (`southamerica-east1` São Paulo como alternativa LATAM) | DPA obligatorio, TLS 1.3 + HMAC-SHA256, contenedor `kuota-face-vision` sin estado/sin disco/sin internet, procesamiento efímero en RAM **[Firmar DPA antes de activar; ver `docs/LEGAL_CHECKLIST_BIOMETRIA_LEY29733.md`]** | Banco 1 | API Rust `kuota-server` + Postgres 18 y segunda opinión facial KYC 1:1 (sin almacenamiento de imágenes ni plantillas biométricas) |
| **Meta Platforms Inc. / Twilio Inc.** | Estados Unidos | SOC 2 Type II, ISO 27001, DPA | Bancos 1, 2 | Entrega de códigos OTP y notificaciones WhatsApp/SMS |
| **Resend Inc.** | Estados Unidos | SOC 2 Type II, TLS | Bancos 1, 3 | Envío de constancias del Libro de Reclamaciones y correos transaccionales |
| **Functional Software Inc. (Sentry)** | Estados Unidos | SOC 2 Type II, redacción automática de PII/CCI/tokens | Bancos 1, 2 | Telemetría técnica de errores de servidor |

---

## 4. Medidas de Seguridad Técnicas y Organizativas (Declaración Jurada RNPDP)
1. **Aislamiento y privilegio mínimo:** Esquema `payments` separado del núcleo `public` con roles de base de datos dedicados (`kuota_core_rw` y `kuota_payments_rw`) y control de doble autorización administrativa (Cuatro Ojos).
2. **Cifrado:** TLS 1.3 en tránsito (HSTS estricto), contraseñas/PIN con scrypt + pimienta criptográfica (`KUOTA_PIN_PEPPER`), secretos de integraciones cifrados en reposo con **AES-256-GCM** (`encryptSecret`).
3. **Trazabilidad inmutable:** Bitácora WORM (`payments.audit_log`) encadenada por SHA-256 + HMAC-SHA256 con triggers de bloqueo contra `UPDATE`/`DELETE` y anclajes periódicos.
4. **Derechos ARCO automatizados:** Flujo de eliminación de cuenta y exportación/rectificación disponible en la app (`DELETE /api/v1/merchants/me/account`) y canal `privacidad@kuota.pro` con respuesta dentro de los plazos legales (acceso: 20 días hábiles; rectificación/cancelación/oposición: 10 días hábiles).
5. **Notificación de incidentes de seguridad (D.S. 016-2024-JUS):** Procedimiento de alerta inmediata vía Sentry + Webhook Ops y notificación a la ANPD dentro de las **48 horas** de conocido un incidente que afecte datos personales. Para incidentes biométricos, revocatoria ARCO (`DELETE /api/v1/merchants/me/biometric-consent`) y monitoreo de deriva, ver [`docs/SOP_VERIFICACION_FACIAL_ZONA_GRIS.md`](SOP_VERIFICACION_FACIAL_ZONA_GRIS.md).
