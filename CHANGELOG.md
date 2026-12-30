# Historial de cambios

Formato libre por fecha, de lo más reciente a lo más antiguo. Los detalles están en `git log`.

## v5.25.0 (versionCode 51) — 2026-12-30
- **Rediseño integral pantalla «Anotar gasto» con paridad Express + Rust (`0065` / `0067`):** fila viva reutilizable `GastoRow`, teclado numérico propio 4×5 en céntimos enteros (`BigInt` racional izquierda-a-derecha, formato `es-PE`, protección división entre cero), entrada mixta (`"3"` pendiente vs `"3 cafés"` descripción), resolución local de categoría `< 300 ms` con aprendizaje 3×, regla adaptativa de las 3 veces, revelación progresiva (**Etiquetas**, **Categoría**, **Más**: Canal, Fecha, Nota), píldora de borrador 5 s + persistencia 24 h y tema claro único `DESIGN.md` verificado en 360 px (`12/12` pruebas `expenseCapture.test.ts`, `234/234` backend Express).
- **KYC Didit v3 + microservicio `kuota-face-worker` 100 % Rust + Ley 29733 (`PR #54`, `#56`, `#57`, `#58`):** reemplazo del prototipo Python `face-vision/` por el crate aislado `kuota-face-worker` (YuNet + alineamiento Umeyama 5-point + AuraFace-v1/SFace vía `ort`, HMAC-SHA256 inter-servicio, CLI `eval_far_frr` con IC 95 % Wilson y cero persistencia biométrica); migraciones `0068`/`0069` (Express) y `0066`/`0067` (Rust) para consentimiento biométrico explícito y telemetría facial sin PII con purga automática a 180 días.
- **Seguridad Office y cadena de suministro (`0` vulnerabilidades `npm audit`):** `X-Admin-Token` exigido incondicionalmente en Office KYC, planes y `face-metrics` (`94fcb25`); actualización de dependencias críticas (`tar 8.2.3`, `minimatch 11.0.31`, `nodemailer 10.6.7`, `@vercel/schedules 0.0.4`, `@types/react 19.3.3`); release oficial [`v5.25.0`](https://github.com/Kuota-inc/kuota-app/releases/tag/v5.25.0) con APK (`9.31 MB`) y AAB (`7.24 MB`, 3 ABIs Rust JNI) firmados.

## v5.24.0 (versionCode 50) — 2026-12-23
- **Ecosistema Backend 100 % Rust (`kuota-rs`) en producción Railway + Android JNI:** workspace Rust edición 2024 (`kuota-core`, `kuota-crypto`, `kuota-server`, `kuota-web`, `kuota-android-jni`) con `#![forbid(unsafe_code)]`, paridad 1:1 v2/v3/Phase4, PostgreSQL 18 con separación bancaria de roles (`MIGRATE_DATABASE_URL` + `DATABASE_URL`), HSTS preload (`100/100` OWASP Archify), `libkuota_android_jni.so` (ARM64/ARMv7/x86_64) y restauración de la interfaz pulida original de Kuota (`DESIGN.md`) sobre el backend Rust.
- **Preparación Play Store y App Links:** `/.well-known/assetlinks.json`, `/kyc/callback`, Sentry en Rust y compilación firmada de APK + AAB.

## v5.22.0–v5.23.0 (versionCode 48–49) — 2026-12-21 / 2026-12-22
- **Arquitectura 10K Concurrencia & Go-Live 5,000 Comercios:** Upstash Redis distribuido (rate-limit, pub/sub, caché de sesión), PgBouncer + pool aislado `kuota_payments_app`, caché L2 RENIEC 30 días, facturación OSE/SUNAT multi-tenant, Group-Commit Audit, Edge CDN SWR + `ETag 304`, SSE anti-storm 10K+, pruebas de carga k6 y expedientes legales ANPD RNPDP + INDECOPI SOP.
- **Hardening integral de ciberseguridad en 7 superficies:** pentesting y remediación (0 críticos) en App, Studio, Office, Growth, Contenido, CX y Archify; ruleset `Protección de main` activo en `Juzakito/kuota-app`.

## v5.16.0–v5.21.1 (versionCode 43–47) — 2026-12-14 / 2026-12-19
- **Kuota Lens IA v2 (`v5.16.0`–`v5.20.0`):** cámara inteligente con Gemini Vision, estándar global GS1 GTIN/EAN, pirámide dual-scale y constancia cromática Von Kries para registrar productos en 1 toque directo al catálogo y Tienda Agentic.
- **Unified Agentic Commerce MCP OAuth 2.1 + Web Nativa PC (`/app`) (`v5.18.0`–`v5.21.1`):** integración MCP para Claude/ChatGPT con botón de pago, checkout en 2 pasos, hardware adaptativo y QA multi-dispositivo con `mobile-agent-testers`.

## v5.12.0–v5.15.0 (versionCode 39–42) — 2026-12-13 / 2026-12-14
- **Proveedores productivos Nivel 1 activos:** Decolecta RENIEC/SUNAT en vivo, Didit KYC v3, Gemini Vision OCR, Google Play Integrity (`warn`) y Sentry con redacción PII.
- **Sistema de diseño unificado `docs/DESIGN.md`:** tipografía Plus Jakarta Sans + Inter, paleta oficial Lavender/White/Persian Blue/Prussian Blue, eliminación de textos simulados y mejoras de encuadre `YapePinPad`.

## v5.9.0 (versionCode 36) — 2026-12-12
- **Agentic Commerce Fase 1 ON (100 % vía órdenes de pago 360 Pay · Modo A cero custodia, sin recarga de saldo):** el agente de compras (in-app y BYO-Agent MCP `kbm_...`) genera órdenes de pago 360 Pay dentro de topes estrictos y los mandatos AP2 operan por defecto en riel `PAY360_COUPON`.
- **Hard-gate obligatorio de límites + barrera idempotente anti-error IA (`0060_v5_9_agentic_buyer_guardrails.sql`):** ningún comprador puede chatear, crear conectores MCP, firmar mandatos AP2 ni emitir órdenes 360 Pay hasta configurar su máximo por compra, presupuesto mensual y tope diario opcional con PIN (`412 BUYER_LIMITS_REQUIRED`); incluye conteo de órdenes pendientes (`max 3`) y deduplicación idempotente automática de 5 minutos (`order_intent_hash`) frente a reintentos o loops de IA.
- **Red de Comercios Kuota Commerce en la App (`GET /api/v1/buyer/network/stores` + pestaña `Comercios`):** directorio vivo filtrable por búsqueda, rubro y distrito con badges RUC/360 Pay, productos destacados tocables y botón 1-toque *«Pedir aquí con mi agente»*.
- **Acceso dual unificado (`Quiero comprar` / `Soy comercio`) + cambio 1-toque:** todo comercio (informal DNI + formal RUC) queda bajo **Soy comercio**; selector doble en Bienvenida e Iniciar sesión, más `POST /api/v1/buyer/activate-from-merchant` para activar o alternar al perfil comprador con el mismo celular y PIN sin repetir OTP.
- **Verificación completa:** `170/170` pruebas backend en 39 suites (60 migraciones), `oxlint --deny-warnings` en `0` warnings/errores y `15/15` pruebas frontend.

## v5.8.0 (versionCode 35) — 2026-12-10
- **Infraestructura 100 % Vercel Fluid Compute + Supabase PostgreSQL:** migración completa de API (`kuota-studio.vercel.app`), portal de auditoría con PIN server-side (`auditoria-archify.vercel.app`), Growth CRM (`kuota-contenido.vercel.app`), Kuota Office (`kuota-growth-office.vercel.app`) y Kuota CX (`kuota-cx.vercel.app`).
- **Planes KuotaPay v5.8 + Multi-POS (`0057_v5_8_pricing_and_pos_points.sql`):** Freemium (`S/ 0`, tope 3 ventas/día con `sqlTime(limaDayStart())`), Basic (`S/ 80 + IGV`, hasta `S/ 5,000/tx`), Pro (`S/ 120 + IGV`, sin límite, 5 usuarios y QRs por sede `pos_label`) + promo Early Adopter diciembre `S/ 0` suscripción.
- **Agentic Commerce (UCP + MCP OAuth 2.1 + AP2) y Sandbox embebible:** 25 herramientas MCP, búsqueda semántica vectorial en PostgreSQL, mandatos delegados firmados y `/agentic/sandbox` embebido en `kuota.pro/agentic`.
- **Kuota Studio PC + APK ligero (`3.45 MB`):** retiro de pantallas duplicadas en móvil (`-2,829` líneas), Modo Simplificado en Studio, sonido dedicado Audio v3 y widget rediseñado.
- **Seguridad y CI 100 % en verde (`169/169` pruebas backend en 15 suites, `15/15` frontend, pentest automatizado `--safe`):** 0 vulnerabilidades `HIGH` (override `zod >= 4.6.7`, Dependabot #18 cerrada) y sincronización determinística sin commits bot duplicados entre `origin` y `vercel-mirror`.

## v4.7.0 (versionCode 28) — 2026-12-03
- **Plazo de liquidación unificado a "48 h hábiles" (PR #39):** textos legales y de producto alineados en backend y app, citando el máximo legal del BCRP.
- **Historial persistente de errores 5xx:** nueva tabla `public.server_error_events` (migración `0045`, sin PII, retención 30 días); `/api/v1/internal/ops/errors` y la pestaña **Errores 5xx** de `/ops` muestran 24 h, 7 días y rutas más afectadas aunque el servidor se reinicie o se despliegue.
- **`agent.routes.ts` modularizado (1,562 → 35 líneas):** `routes/agent/` (configuración, conversaciones, webhooks) + `services/agentInbound.service.ts` (núcleo de mensajes entrantes de WhatsApp).
- **Dependencias al día:** `@capacitor/*` 8.6.3, `framer-motion` 14.14, `posthog-js` 1.457, `autoprefixer` 10.7, `express` 5.3, Kotlin 2.4.21 y Gradle 8.14.4 (build sin warnings de Kotlin). `gradle-wrapper` 9.9 queda pendiente: Gradle ≥ 9.6 es incompatible con el Android Gradle Plugin 8.x que usa Capacitor 8.

## v4.6.0 (versionCode 27) — 2026-12-03
- **Respaldos honestos de Postgres:** el workflow nocturno ya no termina "en verde" sin respaldar (fallaba en silencio por falta de `PROD_DATABASE_URL`): ahora falla en rojo si no hay secreto, rechaza respaldos vacíos y **restaura cada respaldo en un Postgres 18 desechable** verificando tablas, comercios y bitácora antes de darlo por bueno.
- **CI con las 15 suites del backend (157 pruebas, antes 44):** `hardening`, `payments-security`, `kyc`, `pay360`, `provider-payments`, `providerReconciliation`, `contacts` y demás ya corren en cada push; corregida la prueba desalineada de foto de perfil (límite real `AVATAR_MAX_BYTES` = 300 KB) y `npm test` en serie.
- **Monitor de errores 5xx sin PII:** cada respuesta 5xx se registra con ruta normalizada (ids → `:id`) y `X-Request-Id`; si hay ≥ 10 en 5 minutos se emite alerta en logs y correo a operaciones (enfriamiento 30 min). Nuevo `GET /api/v1/internal/ops/errors` y pestaña **Errores 5xx** en `/ops`.
- **0 alertas de seguridad abiertas:** override de `dompurify` a `^3.4.18` (resuelto `3.5.1`, vía `posthog-js`).
- **Dependencias y mantenibilidad:** backend en `typescript 7.0.2`, `@types/node 26`, `uuid 14` y `dotenv 18`; `security.routes.ts` (1,510 líneas) dividido en `routes/security/` por tema (sesiones, recuperación de PIN, biometría, seguridad de cobros) y eliminado código muerto `_legacyPinRecover`.

## v4.5.0 (versionCode 26) — 2026-12-02
- **0 alertas de seguridad `HIGH` en GitHub:** override de `tar` a `^8.0.2` (resuelto `8.1.0`) en `frontend/package.json`, cerrando las 10 alertas Dependabot heredadas de `@capacitor/cli`, más `actions/checkout@v7` y `actions/setup-node@v7` en todos los workflows.
- **Pantalla siempre encendida en *Modo Mostrador* y *Caja en Vivo*:** nuevo `setKeepScreenOn` nativo (`FLAG_KEEP_SCREEN_ON`) + hook `useKeepScreenOn` con Screen Wake Lock API en web/PWA, con interruptor **Luz ON / Auto** en el mostrador y botón **Pantalla ON/OFF** con re-adquisición automática en `/caja/:token`.
- **Accesos directos nativos Android + Corte Z 58 mm:** `res/xml/shortcuts.xml` (mantén presionado el ícono para abrir **Mostrador**, **Venta rápida** o **Cierre de caja** en 1 toque) y botón **Ticket 58 mm (Corte Z)** en *Cierre de caja* con canales, gastos y utilidad neta.
- **PostgreSQL más resistente:** el pool de producción aplica `connectionTimeoutMillis`, `idleTimeoutMillis`, `statement_timeout` y `lock_timeout` configurables (`KUOTA_PG_*`) para que un bloqueo o micro-corte no sature las conexiones.
- **Arranque más liviano y código más mantenible:** animaciones vía `LazyMotion` con features `domMax` cargadas de forma diferida (componentes `m`) y extracción de la conexión WhatsApp (OpenWA + Meta Cloud) a `AgentConnectPanel.tsx` (`AgentScreen.tsx`: 1,610 → ~1,050 líneas).

## v4.4.0 (versionCode 25) — 2026-12-01
- **Calculadora de vuelto y buscador en Venta rápida (`BarcodeQuickPosSheet`):** al cobrar en efectivo muestra billetes peruanos rápidos (`Exacto`, `S/ 10`, `S/ 20`, `S/ 50`, `S/ 100` y `S/ 200` si aplica), monto recibido manual y cálculo en vivo de vuelto o faltante sin bloquear el cobro en 1 toque, más buscador instantáneo por nombre o código de barras.
- **Ajuste rápido de stock (`-` / `+`) en *Mi catálogo* (`SalesCatalogPanel`):** botones compactos en cada fila con actualización optimista, vibración háptica y rollback automático si falla la red.
- **PWA instalable en pantalla completa para *Caja en Vivo* (`/caja/:token`) y *Tienda* (`/t/:slug`):** nuevos manifiestos web (`/caja/:token/manifest.webmanifest`, `/t/:slug/manifest.webmanifest`), ícono vector `/kuota-icon.svg`, metadatos `apple-mobile-web-app-capable` y CSP actualizada (`manifest-src 'self'`).
- **Reducción adicional del APK y limpieza de componentes huérfanos:** activación de `shrinkResources true` + `resourceConfigurations += ["es", "en"]` (con `res/raw/keep.xml` para sonidos y widget nativo) y eliminación de 4 componentes sin uso (`PlanPanel`, `ProfileChooser`, `ProfileSwitcher`, `VenderSheet`).
- **Endurecimiento ERP + Pentest CI `30/30` + Cola offline accionable:** rate-limiting dedicado en `/arco-export`, `/products/bulk-import` y `/sales/:id/void`, 5 controles nuevos en `security-tests/pentest.mjs` (`AUTH-09..11`, `CAJA-01`, `SEO-01`), y botón **"Sincronizar ahora"** en el banner de cola offline en `HomeScreen`.

## v4.3.0 (versionCode 24) — 2026-12-01
- **Anulación auditada de ventas equivocadas (`VOIDED` inmutable):** nuevo endpoint `POST /api/v1/merchants/me/sales/:id/void` con motivo obligatorio y bitácora HMAC (sin borrar filas ni permitir anular cobros con tarjeta POS), descuento inmediato de totales/exportación/Cierre de Caja y botón **"Anular venta equivocada"** + filtro `Anulada` en `SalesScreen`.
- **SEO real para Tiendas Kuota:** nuevos `/robots.txt` (permite `/t/`, `/tienda/`, `/.well-known/ucp` y bloquea `/api/`, `/ops`, `/caja/`, `/pay/`), `/sitemap.xml` dinámico con todas las tiendas activas y datos estructurados Schema.org `application/ld+json` (`Store` + `OfferCatalog` en `PEN`) en `/t/:slug`.
- **Pulido OLED Dark Mode + Buscador y exportación CSV en *Mi catálogo*:** cobertura completa en `html[data-theme='dark']` para badges y paneles pastel (`emerald`, `amber`, `indigo`, `rose`, `sky`, `violet`, `teal`), más buscador instantáneo, filtro **Stock bajo (`<= 3`)** y botón **Exportar CSV** fórmula-seguro en `SalesCatalogPanel`.
- **Observabilidad SQL en `/ops` + Kotlin 0 warnings:** nuevo `GET /api/v1/internal/ops/db-stats` (top consultas lentas vía `pg_stat_statements`, peso por tabla y conexiones) con pestaña **Base de datos** en `/ops`, y migración a `Locale.forLanguageTag` en Android.
- **Poda de deuda legacy v1 y dependencias:** eliminadas 18 pantallas v1 sin referencias (`-5,898` líneas muertas), actualizadas `lucide-react 1.72.0`, `nodemailer 10.4.0`, `@tailwindcss/postcss 4.3.5`, `@vitejs/plugin-react 6.3.0`, `@types/qrcode 1.5.6`, y ampliadas las pruebas (Backend 43 + Frontend 10).

## v4.2.0 (versionCode 23) — 2026-12-01
- **Arranque frío más rápido y Docker más liviano:** carga diferida de `posthog-js` (`-348 kB` / `-118 kB` gzip que ya no se parsean al arrancar el APK sin `VITE_POSTHOG_KEY`) y `@electric-sql/pglite` movido a `devDependencies` (`-18 MB` en la imagen de producción de Railway).
- **Mi catálogo con escáner de código de barras + Importación masiva CSV:** botón de cámara `BarcodeDetector` directo al crear/editar productos y carga por lotes (`POST /api/v1/merchants/me/products/bulk-import`) compatible con CSV estándar y Excel Perú (`;` y prefijo `S/`), con plantilla descargable de 1 clic.
- **Portabilidad de datos Ley 29733 (Derechos ARCO):** nuevo endpoint auditado `GET /api/v1/merchants/me/arco-export` (sin tokens ni secretos) y botón **"Descargar mis datos (Ley 29733)"** en *Mi cuenta › Ayuda y legal*.
- **Modularización de `ProfileScreen.tsx` + 3x pruebas unitarias frontend:** extracción de modales de facturación/suscripciones (`ProfileBillingModals.tsx`) y notificaciones/Yape Parlante (`ProfileNotificationsModal.tsx`), y ampliación de `frontend/test/frontend.test.ts` de 3 a **9 pruebas** (clasificador, SWR, ticket 58 mm, parser CSV, auto-lock y tema OLED).
- **Higiene de repositorio y dependencias:** actualización a `play:integrity 1.6.0`, `google-services 4.6.0`, `oxlint 1.93.0` y `actions/setup-python@v7`, más cierre de PRs duplicados/obsoletos en GitHub.

## v4.1.0 (versionCode 22) — 2026-12-01
- **UX de Ventas simplificada y catálogo modular:** los 10 chips de `SalesScreen` pasan a 2 botones principales (`Mostrador` y `Venta rápida`) + 4 accesos compactos (`Cierre`, `Fiado`, `Gastos`, `Más…` con hoja inferior para CRM, Contable, CSV, WhatsApp y Cobros POS) y extracción de **Mi catálogo** a `SalesCatalogPanel.tsx`.
- **Bloqueo automático configurable (estilo Yape/BCP):** selector `Nunca / 1 min / 3 min / 5 min` en *Cuenta › Seguridad* con pantalla dedicada (`AppLockOverlay`) conectada a la llave biométrica EC P-256 en hardware + PIN y `FLAG_SECURE`, operando en Android y web/PWA.
- **Modo Oscuro OLED (`Claro · Oscuro · Automático`):** selector en *Cuenta › Apariencia* aplicado antes del primer pintado (`main.tsx`) con sincronización automática del `StatusBar` Android.
- **Diagnóstico Pase a Dinero Real (`Go-Live Readiness`) + E2E Web Smoke:** nuevo endpoint `GET /api/v1/internal/golive-readiness` (12 controles sin exponer secretos) con pestaña dedicada en `/ops`, más suite `backend/test/e2e.test.ts` integrada a `Kuota CI`.
- **Release oficial en GitHub (`v4.1.0`):** APK firmado adjunto con SHA-256 marcado como `Latest`.

## v4.0.0 (versionCode 21) — 2026-12-01
- **CI Security en PostgreSQL real + cierre de `HDR-05`:** el job `security` levanta `postgres:16-alpine` y ejecuta `pentest.mjs --safe` (25/25); límite JSON global endurecido a `128kb` y `1500kb` solo en `/avatar`.
- **Watchdog OpenWA:** monitoreo proactivo de sesiones WhatsApp (`/agent/openwa/health` y `/recover`) con alerta en bandeja ante desconexión.
- **Metas de venta, racha y alertas de stock bajo (`<= 3`):** tarjeta de progreso diario/mensual en Inicio con alertas de reposición.
- **CRM de clientes unificado (`/merchants/me/customers`)** y **Reporte Contable Mensual (`/merchants/me/accounting/monthly`)** con desglose de base imponible, IGV 18%, utilidad neta y exportación CSV segura contra fórmulas.
- **Escáner de código de barras EAN-13 + Venta Rápida de Catálogo** (`/products/by-barcode/:code` y `/products/quick-sale`) con descuento automático de stock.

## v3.9.0 (versionCode 20) — 2026-12-01
- **Cuaderno de Fiado + recordatorio WhatsApp** con abonos parciales conciliados directo en Ventas.
- **Gastos diarios + Utilidad Neta** integrados en el Cierre de Caja y su resumen WhatsApp.
- **Caja en Vivo en tiempo real (SSE `< 100 ms`):** `EventSource` con cierre instantáneo al revocar el enlace.
- **Observabilidad y resiliencia:** `X-Request-Id`, logs JSON estructurados, `SIGTERM`/`SIGINT` graceful shutdown y overlay global HTTP `426 APP_UPDATE_REQUIRED`.

## v3.8.0 (versionCode 19) — 2026-11-30
- **Postgres & Rendimiento:** `pg_stat_statements`, eliminación de índice duplicado, compresión `gzip`, `/api/v1/health/deep` y respaldo nocturno automático `pg_dump` en GitHub Actions.
- **Mostrador y Android nativo:** Caja en Vivo (`/caja/:token`) con bloqueo PIN kiosko, `BootReceiver`, guía de optimización de batería y widget nativo de escritorio.
- **Comprobantes y OpenGraph:** tarjeta PNG lista para WhatsApp, ticket térmico 58 mm y tarjetas dinámicas OG SVG en `/t/:slug` y `/pay/:code`.

## v3.7.0 & v3.6.0 (versionCode 17–18) — 2026-11-29
- **Yape Parlante (TTS nativo)**, tendencias de ventas 7 días con clientes frecuentes automáticos, Cierre de Caja diario programable (hora Lima), notificaciones emergentes con canal nativo y limpieza integral de seguridad/auditoría APK (15/15).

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
