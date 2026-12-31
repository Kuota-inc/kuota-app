# Backend de Producción · Única Fuente de Verdad (Kuota Modo Lanzamiento)

Fecha de consolidación: `2026-12-30`  
Repositorio: `github.com/Kuota-inc/kuota-app` (rama `main`)

---

## 1. Arquitectura autoritativa de producción

| Componente | Motor / Runtime | Hosting / URL | Base de datos autoritativa | Rol en producción |
|---|---|---|---|---|
| **App móvil Android (`pe.kuota.app`) y Web App (`app.kuota.pro`)** | **Rust (`kuota-rs` · Axum + Tokio)** | **Railway** — `https://kuota-app-production.up.railway.app/api/v1` (verificado en [`frontend/src/api/client.ts:20`](../frontend/src/api/client.ts)) | **PostgreSQL 18 en Railway** (`DATABASE_URL` privada de Railway) | **Fuente única de verdad de dinero, sesiones, pagos 360 Pay, ventas Yape/Plin, KYC, catálogo, pedidos y SSE en tiempo real.** |
| **Backend Express 5 + TypeScript (`backend/`)** | Node.js / Express 5 | **Vercel** — `https://kuota-studio.vercel.app` | **Supabase PostgreSQL** | **Únicamente Kuota Studio (`/studio`), portales web y backoffice de soporte. Prohibidas las escrituras de dinero en producción.** |
| **Landing comercial (`kuota.pro`)** | Estático / Next | Vercel (`kuota.pro`) | Sin escrituras de dinero | Sitio institucional y legal (no se toca en esta etapa). |

---

## 2. Por qué no existen dos bases de dinero activas

Mantener dos despliegues con bases distintas aceptando escrituras de pagos (`payment_links`, `payments`, `ledger_entries`, `payout_events`, `credit_purchases`, webhooks de 360 Pay) produciría partidas divididas, conciliaciones rotas y doble abono.

Por eso se establecen dos salvaguardas técnicas permanentes en el backend Express (`backend/src/app.ts`):

1. **Verificación crítica al arranque (`checkExpressSingleSourceOfTruth`):**
   - Al inicializar `createApp()` (y al arrancar `backend/src/server.ts`), Express inspecciona variables de configuración (`VITE_API_BASE`, `KUOTA_APP_API_BASE`, `KUOTA_MOBILE_API_BASE`, `KUOTA_PAY_BASE_URL`).
   - Si detecta que la app móvil apunta a un host Express/Vercel en lugar del backend Rust en Railway (`kuota-app-production.up.railway.app`), emite una **advertencia crítica** (`level: "critical"`, `event: "express_mobile_api_misrouted"`).
   - Además, si en producción (`NODE_ENV=production`) llega una petición con cabeceras de la app Android (`X-App-Version-Code`, `X-Kuota-Client: android` o `User-Agent` con `pe.kuota.app` / `Capacitor`), registra una advertencia crítica en el log operativo.
2. **Bloqueo de escrituras cruzadas de dinero en Express (`isExpressMoneyWritesBlocked`):**
   - Cuando `KUOTA_EXPRESS_BLOCK_MONEY_WRITES=1` **o** cuando Express corre en Vercel producción (`NODE_ENV=production` y `VERCEL=1`, salvo opt-in explícito `KUOTA_ALLOW_EXPRESS_MONEY_WRITES=1`), toda escritura (`POST`, `PUT`, `PATCH`, `DELETE`) sobre rutas de dinero (`/api/v1/payment-links`, `/api/v1/webhooks/360pay`, `/api/v1/webhooks/openpay`, `/api/v1/credit/purchases`, `/api/v1/merchants/me/bnpl`, `/api/v1/merchants/me/cashback/withdraw`) se rechaza con **HTTP `503`** (`EXPRESS_MONEY_WRITES_BLOCKED`).
   - No se eliminan ni el backend Express ni sus migraciones (`backend/migrations/0001`–`0069` y `0160_v5_26_launch_mode.sql`); siguen vigentes para Kuota Studio, portales web y suite de pruebas.

---

## 3. Reglas operativas para el lanzamiento con 12 comercios reales

- El APK de producción (`pe.kuota.app`) siempre compila apuntando a `https://kuota-app-production.up.railway.app/api/v1` (`frontend/src/api/client.ts:20`).
- Los webhooks reales de **360 Pay**, **Didit** y **Meta WhatsApp Cloud API** deben apuntar únicamente al servicio Rust en Railway (`https://kuota-app-production.up.railway.app/api/v1/webhooks/...`).
- Ninguna migración de dinero histórica se modifica ni se borran despliegues existentes.
