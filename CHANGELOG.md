# Historial de cambios

Formato libre por fecha, de lo más reciente a lo más antiguo. Los detalles están en `git log`.

## 2026-11-30
- **Monitoreo operativo:** nueva consulta interna `GET /internal/ops/health` (solo administrador) que avisa si la conciliación diaria no corre o deja excepciones, si 360pay capturó un cobro que Kuota no abonó, si suben los webhooks rechazados o con firma inválida y si hay revisiones de riesgo atascadas más de 24 h. Con `?strict=1` responde 503 ante una alerta crítica para conectarlo a un monitor externo. Aún no vigila desembolsos porque no existen (dependen de 360 Pay) y lo declara en la respuesta; ver `docs/monitoreo.md`.
- **Analítica y reporte de fallos:** los eventos de PostHog ahora son una lista cerrada y sus propiedades se limpian antes de salir (sin teléfono, DNI, nombre, PIN ni token; montos en céntimos). Se miden el registro paso a paso, venta rápida, cobro por link, simulador y ventas captadas por el detector. Nuevo `ErrorBoundary`: un error de pantalla ya no deja la app en blanco, muestra «Algo salió mal» con «Reintentar», y los errores no controlados se reportan sin mensaje ni stack. Falta poner la clave de PostHog en el build y medir la compra y el QR (ver `docs/analitica.md`).
- **Catálogo del Proveedor («Mis productos») y vista para el comprador:** el Proveedor registra productos con precio por unidad en céntimos, pedido mínimo en unidades, variantes (solo nombre) y estado activo o pausado, desde su Perfil (`/providers/products`, hasta 100; migración 0036). El comercio ve solo los productos activos al elegir proveedor («Ver sus productos»; `GET /providers/:id/catalog`, sin RUC ni contacto). Aún no se compra por producto: la compra al crédito sigue siendo por monto. No se definieron políticas de pago ni logística porque el PRD no las especifica.
- **Avisos reales del Proveedor:** nueva campana en el panel con los pedidos nuevos con crédito y las compras saldadas de sus comercios (`GET /providers/notifications/feed`, `POST /providers/notifications/seen`), con contador de no leídos; sin pedidos no hay avisos. El consentimiento de notificaciones que elige al registrarse ahora se guarda (migración 0035; antes el endpoint no hacía nada) y rechaza valores inválidos. La pantalla de permisos ya no promete «alertas en tiempo real»: el aviso al celular (push) todavía no existe y la hoja lo dice.
- **Detector de Yape/Plin que se apaga:** si en los últimos 7 días anotaste ventas a mano y el detector no registró ningún aviso, Ventas muestra un aviso con la guía para que Android no lo apague (batería sin restricciones, inicio automático, volver a dar acceso a notificaciones) y un atajo para anotar la venta a mano (`GET /merchants/me/sales/summary` ahora trae `recent`). Es una sospecha, no una certeza. Además se corrigieron las etiquetas: las comprobadas vienen de cobros por link, y los avisos del celular cuentan como declaradas (antes decía «registran solos como comprobados»). Falta la excepción de batería con un solo toque, que necesita código nativo de Android.
- **Montos en soles en el alta de Proveedor:** el límite autorizado se guarda en céntimos enteros en la pantalla (sin pasar por decimales) y el servidor ya no envía un límite mientras la verificación no esté aprobada. El «71 % Ahorro» escrito a mano ahora se calcula con la comisión vigente frente a una referencia de POS de 3.45 % y se rotula como referencial. No quedan dólares ni sufijos «PEN» en la app.
- **Simulador de cuotas independiente** (Comprar › «Simular una compra»): se calcula el monto sin elegir proveedor y muestra cuota inicial, cuotas con fecha, interés, total y TEA. El servidor ahora simula con el nivel real del comercio (antes siempre usaba el nivel 1, así que quien ya tenía un nivel mayor veía una cuota inicial distinta de la que luego se le cobraba). El texto de la pantalla de compra ya no dice «50 % ahora» para todos.
- **Registro con borrador:** Actividad comercial y Productos guardan lo que la persona va escribiendo en el teléfono y lo retoman si cierra la app a medias; se borra al guardar el paso y al cerrar sesión, y no incluye DNI, celular ni PIN. Antes Productos decía «Guardado automático» sin guardar nada; ahora el aviso dice «Borrador guardado en este teléfono».
- **Regla 3.2 con prueba:** una sola compra a crédito activa a la vez ya se exigía en el servidor (`RULE_3_2`, con candado por comercio); ahora hay una prueba que cubre el rechazo de la segunda compra sin consumir cupo, la idempotencia de la primera y que al liquidar el cupo se libera y se puede comprar de nuevo.
- **Listener de Yape/Plin:** ahora solo cuentan los abonos recibidos (los egresos como “Yapeaste” o “pagaste” se ignoran), los montos con separador de miles se leen bien, y el paquete de Yape en Android estaba mal escrito. Los avisos se envían a un endpoint propio (`POST /merchants/me/sales/ingest`), idempotente por aviso y por número de operación, en lugar del “OCR” simulado. Si no hay red o sesión, el aviso espera en una cola del teléfono y se reenvía solo. Siguen siendo ventas declaradas, con tope diario de puntos de score.
- Pruebas del frontend (`npm test`) y un job de CI para ellas.
- **Sin datos de ejemplo en pantalla:** Historial de cuotas, Balance del mes y Estado de formalidad (Perfil) ahora usan datos reales (`GET /credit/installments/history`, `GET /merchants/me/sales/monthly`) o dicen con honestidad que aún no hay; Comprobantes avisa que Kuota todavía no emite boletas ni facturas. La vista previa de alertas del Proveedor y el ahorro estimado ya no muestran cifras inventadas, el siguiente nivel de crédito sale de la tabla de niveles y el registro envía el identificador real del dispositivo.

- **Baja de cuenta del Emprendedor** (Perfil › Cerrar mi cuenta): confirma con PIN, anonimiza nombre, DNI, celular, RUC y datos de verificación, cierra sesiones, dispositivos y huella, y conserva ventas, créditos, cobros y bitácora sin datos personales. No deja cerrar con compras al crédito activas, cuotas pendientes, links abiertos, cobros por liquidar ni perfil de Proveedor (`GET /auth/account/closure-check`, `POST /auth/account/close`). Los avisos de abono pendientes en el teléfono pertenecen a una cuenta y se descartan si entra otra.

- **Higiene de release:** el APK ya no incluye la demo web (`demo.html` ni las respuestas grabadas); los textos de comisión dicen lo mismo que el backend (1 % + IGV, mínimo S/ 4.50 + IGV) y ya no prometen una comisión “fija”.

- **Agregar RUC más estricto:** el servidor exige el dígito verificador (módulo 11) y que el RUC figure como ACTIVO en SUNAT antes de guardarlo (`RUC_INVALID`, `RUC_NOT_ACTIVE`); antes un dígito verificador incorrecto pasaba como «aproximado». La app avisa al instante cuando el RUC escrito no es válido. No se tocó `validateRuc` del servicio SUNAT, que usan otros flujos (proveedores) con RUC de prueba.
- **Catálogo: editar y borrar productos** (Perfil › Mis productos): edición en el lugar con validación del servidor y borrado con confirmación; borrar libera cupo del tope de 50 (`PATCH/DELETE /merchants/me/products/:id`). Si el catálogo no carga, ahora lo dice con «Reintentar» en vez de mostrar «Aún no tienes productos».
- **Cuaderno digital** (Ventas › Cuaderno: gastos y cierre del día): anota gastos en segundos (monto, categoría y detalle opcional), ve el cierre de hoy o los últimos 7 días con ingresos − egresos (ganancia o pérdida) y compártelo por WhatsApp. Migración `0034_expenses`; `POST/DELETE /merchants/me/expenses` y `GET /merchants/me/cashbook`. Los egresos son declarados: **no entran al score**; los ingresos separan comprobado de declarado. Al dar de baja la cuenta se borra el texto libre de los gastos y se conservan los montos.
- **Reporte de ventas** (Ventas › Ver y compartir reporte): por últimos 7 días, este mes o mes anterior, con total, número de ventas, ticket promedio y comprobado vs declarado; se comparte por WhatsApp (menú de compartir o `wa.me`). Lo declarado se rotula como «sin comprobar». `GET /merchants/me/sales/report?from&to` calcula todo en días de Lima (máx. 93 días). Aún no exporta PDF ni Excel.
- **Calendario de cuotas:** ahora muestra las cuotas de todas tus compras (antes solo la activa), con «vencida» decidido por el servidor según el día de Lima (`GET /credit/installments/calendar`). Si no se pueden cargar las cuotas lo dice, en vez de mostrar el calendario vacío. No incluye botón de pagar: el pago de cuotas solo existe en sandbox hasta conectar el proveedor de pagos.
- **Cerrar sesión de verdad:** ahora también se revoca en el servidor el refresh token de este teléfono (`POST /auth/token/revoke`, siempre 204) y se borra del teléfono, además de limpiar las ventas detectadas sin enviar. Antes el refresh token quedaba válido hasta 90 días y podía reabrir la sesión sin PIN. La pantalla de Login muestra el mensaje real de bloqueo del PIN (con los minutos).
- **Catálogo de productos:** tope de 50 por comercio (alta manual, onboarding e importación, decidido por el servidor) e importación desde CSV `nombre;precio` (acepta `12,50`, `S/ 1,250.00`, encabezado y comillas; informa qué líneas se saltó y por qué). `POST /merchants/me/products/import`. El alta manual ahora exige precio en céntimos enteros.
- **Centro de notificaciones** (campana de Inicio): bandeja con cuotas por vencer (3 días), vencidas, pagos registrados y compras a crédito de los últimos 30 días, con marca «Nuevo» y contador real de no leídas (`GET /merchants/me/notifications/feed`). Se calcula de datos reales: no hay avisos inventados.
- **Detalle del Score** (Inicio › Ver detalle y cómo subirlo): cada señal con su aporte y su máximo, cómo mejorarla y cuántos puntos faltan para el siguiente nivel (`GET /credit/score/me` ahora incluye `components` y `next_level`). El componente “Pagos Yape/Plin comprobados” aún no suma, porque los avisos del celular no son comprobantes.
- **Compras a crédito:** Perfil › Historial muestra tus compras con su recibo y cuántas cuotas llevas pagadas (`GET /credit/purchases`).
- **Consentimientos:** la versión de Términos y Privacidad que se registra al crear la cuenta la decide el servidor (`KUOTA_TERMS_VERSION`, `KUOTA_PRIVACY_VERSION`), no el celular. Si un link vence, el aviso explica que el monto y el concepto siguen en pantalla para generar uno nuevo.

## 2026-11-12
- Licencia explícita (todos los derechos reservados), y en GitHub: secret scanning con push protection, actualizaciones de seguridad de Dependabot, reporte privado de vulnerabilidades y etiquetas del repositorio.
- APK de pruebas versionado en `releases/` con su SHA-256; documentación completa (arquitectura, despliegue, seguridad, contribuir); CI, plantillas y Dependabot; material de diseño ordenado en `docs/diseno/`; menos avisos de lint.

## 2026-11-11
- **Huella:** registro real de huella (clave del Keystore que solo se abre con la huella y se invalida si cambian las huellas del teléfono) y uso de la huella en el teclado del PIN (cobros, confirmaciones, cuenta de abono).
- **Foto de perfil** de Emprendedor y Proveedor (cámara o galería), visible para quien paga, escanea un QR o busca por celular.
- **Cobrar y pagar:** buscador por nombre o celular que valida si el contacto tiene Kuota (limitado, auditado y sin datos de más), lector de QR con confirmación de comercio y monto, pantalla *Nueva Venta* y hoja *Vender* según el diseño de Stitch.
- **Panel del Proveedor** rediseñado (Inicio, Ventas, Clientes, Depósitos) con datos reales; “Proveedor” en vez de “Provider”.
- **Integridad:** se quitaron las cifras, promociones y talleres de ejemplo; el score es uno solo; pagar una cuota o liquidar una compra exige modo simulado o banco; el “OCR” ya no inventa montos; saludo según la hora de Lima; fechas legibles.
- **Perfiles:** el cambio entre Emprendedor y Proveedor ya no cierra la sesión (token del proveedor rotado) y vender como proveedor vuelve a su panel.
- **Dependencias:** se quitó `openpay` (sin uso, 7 vulnerabilidades); auditoría de producción en 0.
- Reglas de finales de línea (LF) y `.editorconfig`.

## 2026-11-10
- **Perfiles y RUC:** RUC como llave, doble perfil Emprendedor/Proveedor con una sola cuenta, paywall de Kuota Payments al vender.
- **Cobros:** comisión configurable, mínima de S/ 4.50 + IGV, planes Basic y Pro, monto mínimo S/ 10.
- **Seguridad:** batería de ataques automatizada (backend y APK), titularidad del RUC, APK de release firmado, tokens en el Keystore, R8 y fijado de certificados.
- **Identidad:** carnet de extranjería para el emprendedor y el representante legal del proveedor.
- **Proveedor:** panel con cuenta de abono (CCI + PIN), pedidos y cobros.

## 2026-11-07
- Bloqueo de la app con PIN, miniatura oculta, listener real de Yape/Plin, Libro de Reclamaciones con avisos por correo (SMTP o Resend).
- Token de identidad por dispositivo, KYC sin auto-aprobar, vigilancia de la bitácora, documentación de ciberseguridad y de cumplimiento regulatorio.
- TEA/TCEA reales en las simulaciones de crédito (interés plano 5.5 %), rediseño de la página de pago, fuentes e íconos incluidos en la app.

## 2026-11-06
- Scoring (señales de la app y externas), P2P aKuotas, conformidad del enganche con Openpay, página `/pay/:código`, recuperación de PIN por DNI y correcciones del testeo en APK.

## 2026-11-05
- Backend sobre Postgres con zona de dinero aislada y CI; integración con 360pay y Didit; app Android con Capacitor; despliegue (primero Render, luego Railway).

## 2026-11-04
- Primera versión: app fintech de crédito y cobros (frontend y backend).
