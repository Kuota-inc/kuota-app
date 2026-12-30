# Backend de Producción — Una sola fuente de verdad

Fecha: 2026-12-30  
Ámbito: Lanzamiento piloto de Kuota con 12 comercios reales.

## 1. Arquitectura oficial de producción

| Superficie | Backend que la atiende | Base de datos | Escrituras de dinero |
| --- | --- | --- | --- |
| **App móvil Kuota (`pe.kuota.app`, APK/AAB Capacitor) y WebApp operativa** | **Backend 100 % Rust (`kuota-rs/crates/kuota-server`) desplegado en Railway** (`https://kuota-app-production.up.railway.app/api/v1`, ver [`frontend/src/api/client.ts:20`](../frontend/src/api/client.ts#L20)) | **PostgreSQL 18 en Railway** (instancia única operativa) | **Sí** (única fuente de verdad para links de cobro, pagos 360pay, ledger, ventas y liquidaciones) |
| **Kuota Studio (`/studio`) y portales web (`/t/:slug`, `/agentic`, `/ops`, legales)** | **Backend Express 5 + TypeScript (`backend/`)** (despliegue serverless en Vercel / portal web) | **Supabase (PostgreSQL)** | **No — bloqueadas en producción** (`503 EXPRESS_MONEY_WRITE_BLOCKED`) |

## 2. Por qué existe esta separación (y qué protege)

Durante la transición al motor 100 % Rust coexistieron dos despliegues (`kuota-rs` en Railway contra PostgreSQL 18 y `backend/` Express en Vercel contra Supabase). Si la app móvil o un webhook de pasarela escribiera dinero en ambos backends, se partiría la contabilidad (`payment_links`, `payments`, `ledger_entries`, `sales`, `electronic_receipts`) entre dos bases distintas sin replicación bidireccional.

Regla operativa inamovible para el lanzamiento:

1. **La app móvil apunta exclusivamente al backend Rust en Railway** (`https://kuota-app-production.up.railway.app/api/v1`, configurado como valor por defecto en `frontend/src/api/client.ts:20`).
2. **PostgreSQL 18 en Railway es la única base de verdad para operaciones de dinero** de los 12 comercios de lanzamiento.
3. **Express (`backend/`) no se elimina ni se migran sus datos todavía**, pero queda estrictamente acotado a **Kuota Studio y portales web** sobre Supabase, **sin escrituras de dinero**.

## 3. Controles técnicos implementados en `backend/src/app.ts`

1. **Verificación de arranque (`logStartupExpressMobileWarning`):**
   - Si al iniciar Express detecta que `KUOTA_MOBILE_API_BASE` / `VITE_API_BASE` apunta al origen de Express (`VERCEL_URL`, `KUOTA_EXPRESS_ORIGIN` o `kuota-studio.vercel.app`), o si en modo portal producción se habilita `KUOTA_ALLOW_APK_ORIGIN=1`, registra inmediatamente un log de nivel `critical` (`event: "express_mobile_app_misrouted"`).
2. **Detección en tiempo de ejecución:**
   - Si llega a Express una petición con señales de la app móvil (`Origin: capacitor://localhost` o `https://localhost`, `X-Kuota-Client: android|mobile`, o `X-App-Version-Code` sin `X-Kuota-Client: studio`) estando en producción o con `KUOTA_EXPRESS_PORTAL_ONLY=1`, registra un log `critical` (`event: "express_mobile_app_traffic_detected"`).
3. **Bloqueo de escrituras cruzadas de dinero (`isExpressPortalOnlyMode`):**
   - Activo automáticamente cuando `KUOTA_EXPRESS_PORTAL_ONLY=1`, o en `NODE_ENV=production` cuando Express corre en Vercel (`VERCEL`) o apunta a Supabase (`DATABASE_URL` contiene `supabase.co`/`supabase.com`) salvo override explícito `KUOTA_EXPRESS_ALLOW_MONEY_WRITES=1`.
   - Rechaza con HTTP `503` y `{ error: { code: "EXPRESS_MONEY_WRITE_BLOCKED", message } }` toda mutación (`POST`/`PUT`/`PATCH`/`DELETE`) sobre rutas de dinero (`/api/v1/payment-links`, `/api/v1/webhooks/360pay`, `/api/v1/webhooks/openpay`, `/api/v1/sandbox/360pay`, `/api/v1/sandbox/openpay`, `/api/v1/credit/purchases`, `/api/v1/credit/installments`, `/api/v1/merchants/me/cashback/withdraw`, `/api/v1/merchants/me/bnpl/orders`, `/api/v1/merchants/me/sales`).

## 4. Qué NO se toca en esta fase

- No se borra el directorio `backend/` ni ninguna migración existente (`0001`–`0069`).
- No se migran datos entre Supabase y Railway PostgreSQL 18 ni se eliminan despliegues activos.
- Las nuevas migraciones (`0070`–`0073`) se mantienen espejadas de forma idéntica en `backend/migrations/` y `kuota-rs/migrations/`.
