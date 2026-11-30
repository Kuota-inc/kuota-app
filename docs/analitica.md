# Analítica de producto y reporte de fallos

La app usa PostHog (`frontend/src/lib/analytics.ts`). Solo se activa si el build trae `VITE_POSTHOG_KEY`; sin esa clave todo es inocuo. Sin autocaptura, sin grabación de sesión y con persistencia en memoria.

## Reglas de privacidad
- `distinct_id` es el id opaco del comercio o proveedor; nunca teléfono, DNI, RUC, nombre, correo, PIN ni token.
- Los montos viajan como enteros en céntimos (`*_cents`).
- `track()` limpia las propiedades con `sanitizeProps` (`services/analyticsEvents.ts`): descarta claves sensibles, objetos, arreglos, textos de más de 64 caracteres y textos con 6 o más dígitos seguidos.
- Los eventos son una lista cerrada (`ANALYTICS_EVENTS`): TypeScript rechaza nombres nuevos hasta que se agreguen ahí y a esta guía.
- Los fallos se reportan con `errorInfo`: tipo (`render`, `window`, `promise`), nombre del error y, si existen, estado HTTP y código en MAYÚSCULAS. Nunca el mensaje ni el stack.

## Eventos
| Evento | Propiedades | Dónde |
|---|---|---|
| `screen_view` | `screen` | navegación |
| `onboarding_step_done` | `role?`, `step`: identity, activity, products, pin | pantallas de registro |
| `sale_recorded` | `source: MANUAL`, `amount_cents` | Ventas › venta rápida |
| `listener_sales_captured` | `count` | detector de Yape/Plin |
| `payment_link_created` | `amount_cents` | Cobrar por link |
| `installment_simulated` | `amount_cents` | Comprar › Simular |
| `app_error` | `kind`, `error_name`, `status?`, `code?` | ErrorBoundary y manejadores globales |

Definidos pero aún sin instrumentar: `kuotear_sell_tapped`, `kuotear_buy_tapped`, `buy_search_sheet_opened`, `buy_qr_scan_opened`, `buy_qr_scan_success`, `buy_qr_scan_failed`, `buy_purchase_confirmed`.

## Embudos para armar en PostHog
1. **Registro:** `onboarding_step_done` identity → activity → products → pin. La caída entre pasos dice dónde se abandona.
2. **Primer cobro:** `payment_link_created` por comercio nuevo (primer evento en los 7 días siguientes al pin).
3. **Primera venta:** `sale_recorded` o `listener_sales_captured`.
4. **Primera compra al crédito:** `installment_simulated` → `buy_purchase_confirmed` (este último falta instrumentar).
5. **Fallos:** `app_error` por `kind` y versión de la app; alerta si sube respecto a la semana anterior.

## Fallos
`ErrorBoundary` envuelve la app y la pantalla de pago: ante un error de render muestra «Algo salió mal» con «Reintentar» en lugar de pantalla en blanco. `installErrorReporting()` (en `main.tsx`) captura `error` de la ventana (solo con objeto de error) y `unhandledrejection`.

## Pendiente
- Configurar `VITE_POSTHOG_KEY` en el build de producción (no está en git).
- Instrumentar los eventos de compra y escaneo QR.
- Texto de privacidad para el usuario sobre la analítica (decisión legal).
