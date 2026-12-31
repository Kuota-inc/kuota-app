# Verificación Automática de la Auditoría contra el Código Actual

> **Generado:** 2026-12-31 21:59 UTC  
> **Versión de la app en el código:** v5.25.0 (2026-12-30)  
> **Cómo se genera:** el agente `kuota-portal-agent` ejecuta `.github/scripts/audit-verify.py` en cada push a `main`. Lee el código y compara; no usa los informes manuales como fuente de verdad.

---

## 1. Cifras del código vs. lo documentado

| Concepto | En el código hoy | Documentado en los informes | Lectura |
| :--- | :--- | :--- | :--- |
| Endpoints HTTP declarados en `backend/src/routes` | **350** | 14 (críticos, inventario 02) | El inventario cubre solo los críticos; hay 336 rutas sin documentar. |
| Controles de seguridad (`CTL-*`) | n/d (se catalogan a mano) | 27 | Revisar si hay controles nuevos desde v4.0. |
| Hallazgos (`FND-*`) | 6 verificados | 6 | Ver sección 2. |
| Migraciones SQL | **69** | n/d | Las migraciones nuevas pueden afectar controles de datos. |
| Archivos de prueba backend / frontend | **24** / **4** | n/d | |

### Endpoints por archivo de rutas

| Archivo | Rutas |
| :--- | ---: |
| `buyer.routes.ts` | 43 |
| `store.routes.ts` | 39 |
| `internal.routes.ts` | 36 |
| `merchant.routes.ts` | 26 |
| `provider.routes.ts` | 25 |
| `agentProtocol.routes.ts` | 20 |
| `mcpOAuth.routes.ts` | 17 |
| `paymentLink.routes.ts` | 17 |
| `onboarding.routes.ts` | 16 |
| `legal.routes.ts` | 13 |
| `dailyCloseAndPush.routes.ts` | 10 |
| `credit.routes.ts` | 9 |
| `merchantErp.routes.ts` | 9 |
| `seo.routes.ts` | 9 |
| `fiadoExpenses.routes.ts` | 8 |
| `public.routes.ts` | 7 |
| `reconciliation.routes.ts` | 7 |
| `agentMetaSignup.routes.ts` | 6 |
| `webhook.routes.ts` | 6 |
| `dev.routes.ts` | 5 |
| `storePage.routes.ts` | 5 |
| `cashierPage.routes.ts` | 4 |
| `payPage.routes.ts` | 4 |
| `agenticLandingPage.routes.ts` | 3 |
| `studioPage.routes.ts` | 2 |
| `webAppPage.routes.ts` | 2 |
| `opsPage.routes.ts` | 1 |
| `providerPayments.routes.ts` | 1 |

> Las rutas se declaran relativas al prefijo con el que `app.ts` monta cada archivo; el catálogo completo está en la sección 3.

---

## 2. Estado actual de cada hallazgo

| ID | Hallazgo | Estado hoy | Evidencia encontrada en el código |
| :--- | :--- | :--- | :--- |
| **FND-01** | Revocación mono-dispositivo vs multi-cajero | `VIGENTE` | `revokeSessions(... exceptDeviceId)` sigue revocando las demás sesiones del comercio (backend/src/security/auth.ts). |
| **FND-02** | Aislamiento multi-tenant solo en la capa de aplicación | `VIGENTE` | No hay `ENABLE ROW LEVEL SECURITY` en migraciones ni en el código: el aislamiento sigue dependiendo de `WHERE merchant_id`. |
| **FND-03** | Simulación de liquidación en producción | `MITIGADO` | `devRouter` solo se monta si `!config.isProd` (backend/src/app.ts): en producción `/api/v1/dev/*` responde 404, como pedía el criterio de aceptación. |
| **FND-04** | Comisión mínima fija en micro-transacciones | `VIGENTE` | `MIN_FEE_CENTS = 450` (S/ 4.50). |
| **FND-05** | Plazo de liquidación de 48 horas | `REVISAR` | Los textos ya dicen "48 horas hábiles" (máximo legal, BCRP Circular 0026-2026), pero `KUOTA_SETTLEMENT_CALENDAR_MODE` sigue por defecto en `PENDING_360_VALIDATION`: falta confirmar por escrito el plazo contractual con 360Pay. |
| **FND-06** | Bitácora WORM y superusuario de base de datos | `VIGENTE` | Ninguna migración revoca privilegios sobre `audit_log`: la protección sigue dependiendo de triggers. |

**Leyenda:** `VIGENTE` = la evidencia del hallazgo sigue en el código. `MITIGADO` = el código ya aplica la recomendación. `REVISAR` = la evidencia cambió o no se encontró; requiere lectura humana.

---

## 3. Catálogo completo de endpoints detectados en el código

Generado por el agente a partir de `backend/src/routes/*.ts`. Es un inventario de lo que existe, no un análisis de seguridad: el detalle de autenticación y roles de los críticos está en el informe 02.

### `agentMetaSignup.routes.ts` (6)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/whatsapp/quick-connect` |
| `GET` | `/whatsapp/status` |
| `POST` | `/whatsapp/disconnect` |
| `GET` | `/meta/embedded-signup/config` |
| `GET` | `/meta/embedded-signup/callback` |
| `POST` | `/meta/embedded-signup/exchange` |

### `agentProtocol.routes.ts` (20)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/` |
| `POST` | `/agents/register` |
| `GET` | `/stores` |
| `GET` | `/stores/:slug` |
| `GET` | `/stores/:slug/catalog` |
| `POST` | `/stores/:slug/quote` |
| `POST` | `/orders` |
| `GET` | `/orders/:id/payment` |
| `GET` | `/orders/:id` |
| `GET` | `/merchants/search` |
| `GET` | `/catalog/search` |
| `POST` | `/checkouts` |
| `GET` | `/checkouts/:id` |
| `PATCH` | `/checkouts/:id` |
| `POST` | `/checkouts/:id/complete` |
| `POST` | `/checkouts/:id/cancel` |
| `POST` | `/orders/:id/cancel` |
| `GET` | `/` |
| `DELETE` | `/` |
| `POST` | `/` |

### `agenticLandingPage.routes.ts` (3)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/agentic-leads` |
| `GET` | `/` |
| `GET` | `/sandbox` |

### `buyer.routes.ts` (43)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/register` |
| `POST` | `/activate-from-merchant` |
| `POST` | `/login` |
| `GET` | `/me` |
| `POST` | `/wallet/topup` |
| `GET` | `/wallet/txns` |
| `PUT` | `/agent/settings` |
| `GET` | `/agent/orders` |
| `POST` | `/agent/request` |
| `POST` | `/agent/orders/:id/confirm` |
| `POST` | `/agent/orders/:id/cancel` |
| `PUT` | `/preferences` |
| `PUT` | `/profile` |
| `POST` | `/pin/change` |
| `GET` | `/devices` |
| `POST` | `/devices/:id/revoke` |
| `POST` | `/logout` |
| `POST` | `/account/delete` |
| `GET` | `/budget` |
| `PUT` | `/budget` |
| `GET` | `/network/stores` |
| `GET` | `/network/stores/:slug` |
| `GET` | `/agent/messages` |
| `POST` | `/agent/messages` |
| `POST` | `/agent/voice` |
| `POST` | `/proposals/:id/choose` |
| `POST` | `/orders/direct` |
| `GET` | `/orders` |
| `POST` | `/orders/:id/confirm-delivery` |
| `POST` | `/orders/:id/cancel` |
| `POST` | `/orders/:id/rate` |
| `POST` | `/orders/:id/refunds` |
| `GET` | `/learned-preferences` |
| `DELETE` | `/learned-preferences/:itemId` |
| `DELETE` | `/learned-preferences` |
| `PUT` | `/avatar` |
| `DELETE` | `/avatar` |
| `GET` | `/mcp-connectors` |
| `POST` | `/mcp-connectors` |
| `DELETE` | `/mcp-connectors/:id` |
| `GET` | `/mandates` |
| `POST` | `/mandates` |
| `POST` | `/mandates/:id/revoke` |

### `cashierPage.routes.ts` (4)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/:token/feed` |
| `GET` | `/:token/stream` |
| `GET` | `/:token/manifest.webmanifest` |
| `GET` | `/:token` |

### `credit.routes.ts` (9)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/line` |
| `GET` | `/levels` |
| `POST` | `/simulations` |
| `POST` | `/purchases` |
| `GET` | `/purchases/active` |
| `POST` | `/installments/:id/pay` |
| `POST` | `/purchases/:id/settle` |
| `GET` | `/score/me` |
| `POST` | `/scoring/signals` |

### `dailyCloseAndPush.routes.ts` (10)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/devices/push-token` |
| `DELETE` | `/devices/push-token` |
| `GET` | `/devices/push-status` |
| `GET` | `/daily-close` |
| `PUT` | `/daily-close/settings` |
| `POST` | `/daily-close/send` |
| `GET` | `/sales/insights` |
| `GET` | `/cashier-link` |
| `POST` | `/cashier-link` |
| `DELETE` | `/cashier-link` |

### `dev.routes.ts` (5)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/reset-pin` |
| `POST` | `/reset-accounts` |
| `POST` | `/set-test-pin` |
| `POST` | `/settle-pending` |
| `POST` | `/provider-token` |

### `fiadoExpenses.routes.ts` (8)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/receivables` |
| `POST` | `/receivables` |
| `POST` | `/receivables/:id/payments` |
| `POST` | `/receivables/:id/remind` |
| `DELETE` | `/receivables/:id` |
| `GET` | `/expenses` |
| `POST` | `/expenses` |
| `DELETE` | `/expenses/:id` |

### `internal.routes.ts` (36)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/reconciliation/run` |
| `POST` | `/reconciliation/scheduled` |
| `POST` | `/maintenance/run` |
| `GET` | `/reconciliation/runs` |
| `GET` | `/complaints` |
| `POST` | `/complaints/:code/respond` |
| `GET` | `/audit/verify` |
| `POST` | `/audit/anchor` |
| `GET` | `/audit` |
| `GET` | `/risk/rules` |
| `PUT` | `/risk/rules/:id` |
| `GET` | `/risk/lists` |
| `POST` | `/risk/lists` |
| `DELETE` | `/risk/lists/:kind/:value` |
| `GET` | `/risk/reviews` |
| `POST` | `/risk/reviews/:linkId/resolve` |
| `GET` | `/risk/metrics` |
| `GET` | `/kyc` |
| `GET` | `/kyc/face-metrics` |
| `GET` | `/costs` |
| `POST` | `/kyc/:publicId/review` |
| `GET` | `/ruc-reviews` |
| `POST` | `/ruc-reviews/:merchantId/:decision` |
| `POST` | `/sessions/revoke` |
| `GET` | `/features` |
| `PUT` | `/features/:name` |
| `POST` | `/reminders/dispatch` |
| `POST` | `/payout-events` |
| `GET` | `/payout-events` |
| `GET` | `/disputes` |
| `POST` | `/disputes/:id/resolve` |
| `GET` | `/deletions` |
| `GET` | `/ops/health` |
| `GET` | `/golive-readiness` |
| `GET` | `/ops/db-stats` |
| `GET` | `/ops/errors` |

### `legal.routes.ts` (13)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/legal/privacidad` |
| `GET` | `/legal/transferencias-internacionales` |
| `GET` | `/legal/rnpdp` |
| `GET` | `/legal/terminos` |
| `GET` | `/api/v1/legal/compliance-manifest` |
| `POST` | `/api/v1/legal/consents` |
| `GET` | `/libro-de-reclamaciones` |
| `GET` | `/legal/libro-de-reclamaciones` |
| `GET` | `/legal/reclamaciones` |
| `GET` | `/reclamaciones` |
| `POST` | `/api/v1/complaints` |
| `GET` | `/legal/eliminar-cuenta` |
| `POST` | `/api/v1/legal/eliminar-cuenta` |

### `mcpOAuth.routes.ts` (17)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/oauth-protected-resource` |
| `GET` | `/oauth-protected-resource/mcp/buyer` |
| `GET` | `/oauth-protected-resource/mcp/store` |
| `GET` | `/oauth-protected-resource/mcp/merchant` |
| `GET` | `/oauth-protected-resource/mcp` |
| `GET` | `/oauth-protected-resource/api/v1/mcp` |
| `GET` | `/oauth-authorization-server` |
| `GET` | `/oauth-authorization-server/mcp` |
| `GET` | `/oauth-authorization-server/mcp/buyer` |
| `GET` | `/oauth-authorization-server/mcp/store` |
| `GET` | `/oauth-authorization-server/mcp/merchant` |
| `GET` | `/openid-configuration` |
| `POST` | `/register` |
| `GET` | `/authorize` |
| `POST` | `/authorize` |
| `POST` | `/token` |
| `POST` | `/revoke` |

### `merchant.routes.ts` (26)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/plan` |
| `POST` | `/plan` |
| `GET` | `/profile-access` |
| `GET` | `/ruc/lookup/:ruc` |
| `POST` | `/ruc` |
| `POST` | `/sales/activate` |
| `POST` | `/provider-profile` |
| `GET` | `/home` |
| `GET` | `/notifications/preferences` |
| `PUT` | `/notifications/preferences` |
| `POST` | `/notifications/seen` |
| `GET` | `/kuotear` |
| `GET` | `/welcome-summary` |
| `GET` | `/products` |
| `POST` | `/products` |
| `GET` | `/sync/version` |
| `GET` | `/sync/stream` |
| `GET` | `/sync/state` |
| `GET` | `/sales/summary` |
| `GET` | `/sales` |
| `POST` | `/sales` |
| `POST` | `/sales/ocr` |
| `GET` | `/score` |
| `POST` | `/contacts/lookup` |
| `PUT` | `/avatar` |
| `DELETE` | `/avatar` |

### `merchantErp.routes.ts` (9)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/goals` |
| `PUT` | `/goals` |
| `GET` | `/customers` |
| `GET` | `/accounting/monthly` |
| `GET` | `/products/by-barcode/:code` |
| `POST` | `/products/quick-sale` |
| `POST` | `/products/bulk-import` |
| `GET` | `/arco-export` |
| `POST` | `/sales/:id/void` |

### `onboarding.routes.ts` (16)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/sessions` |
| `POST` | `/otp/send` |
| `POST` | `/otp/verify` |
| `PUT` | `/sessions/:id/merchant-location` |
| `GET` | `/kyc-capabilities` |
| `GET` | `/reniec/:dni` |
| `POST` | `/dni/scan` |
| `POST` | `/sessions/:id/merchant-identity` |
| `GET` | `/merchant-kyc/:requestId` |
| `POST` | `/merchant-kyc/:requestId/verification` |
| `POST` | `/merchant-kyc/:requestId/documents` |
| `GET` | `/sessions/:id` |
| `PUT` | `/sessions/:id/merchant-activity` |
| `PUT` | `/sessions/:id/products` |
| `POST` | `/sessions/:id/complete` |
| `POST` | `/sessions/:id/security-pin` |

### `opsPage.routes.ts` (1)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/` |

### `payPage.routes.ts` (4)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/order/:orderId/og.svg` |
| `GET` | `/order/:orderId` |
| `GET` | `/:code/og.svg` |
| `GET` | `/:code` |

### `paymentLink.routes.ts` (17)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/quote` |
| `POST` | `/webhook` |
| `GET` | `/public/:code` |
| `POST` | `/` |
| `GET` | `/` |
| `GET` | `/overview` |
| `GET` | `/pos-points` |
| `POST` | `/bulk` |
| `GET` | `/:id/detail` |
| `POST` | `/:id/reminders` |
| `POST` | `/:id/refund` |
| `POST` | `/:id/dispute` |
| `GET` | `/:id` |
| `PATCH` | `/:id/customer` |
| `POST` | `/:id/issue` |
| `POST` | `/:id/sync-360pay` |
| `POST` | `/:id/cancel` |

### `provider.routes.ts` (25)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/kyc/business-lookup/:ruc` |
| `GET` | `/kyc/sunat-stats` |
| `GET` | `/kyc/ruc/:ruc` |
| `POST` | `/businesses/confirm` |
| `POST` | `/kyc/requests` |
| `GET` | `/kyc/requests/:publicId` |
| `POST` | `/kyc/requests/:publicId/documents` |
| `POST` | `/kyc/requests/:publicId/verification` |
| `PUT` | `/activity` |
| `POST` | `/geo/reverse` |
| `GET` | `/geo/ip-lookup` |
| `GET` | `/geo/search` |
| `PUT` | `/location` |
| `PUT` | `/notifications` |
| `GET` | `/savings-estimate` |
| `PUT` | `/settlement-account` |
| `GET` | `/orders` |
| `PUT` | `/avatar` |
| `DELETE` | `/avatar` |
| `GET` | `/me` |
| `POST` | `/logout` |
| `POST` | `/activate` |
| `GET` | `/recommended` |
| `GET` | `/affiliated` |
| `GET` | `/by-qr` |

### `providerPayments.routes.ts` (1)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/session` |

### `public.routes.ts` (7)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/features` |
| `GET` | `/stats` |
| `GET` | `/legal/documents` |
| `GET` | `/orders/:orderId/pay-info` |
| `GET` | `/avatar/:token` |
| `GET` | `/product-media/:token` |
| `GET` | `/faq` |

### `reconciliation.routes.ts` (7)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/overview` |
| `POST` | `/statements/import` |
| `POST` | `/vouchers` |
| `POST` | `/vouchers/scan` |
| `POST` | `/run` |
| `POST` | `/vouchers/:id/approve` |
| `POST` | `/vouchers/:id/reject` |

### `seo.routes.ts` (9)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/fonts/kuota-fonts.css` |
| `GET` | `/fonts/:file` |
| `GET` | `/brand/:file` |
| `GET` | `/kuota-icon.svg` |
| `GET` | `/favicon.svg` |
| `GET` | `/apple-touch-icon.png` |
| `GET` | `/favicon.ico` |
| `GET` | `/robots.txt` |
| `GET` | `/sitemap.xml` |

### `store.routes.ts` (39)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/me` |
| `PUT` | `/me` |
| `POST` | `/me/publish` |
| `POST` | `/me/pause` |
| `GET` | `/me/products` |
| `POST` | `/me/products/bulk` |
| `PUT` | `/me/inventory/bulk` |
| `POST` | `/me/products` |
| `POST` | `/me/products/ai-scan` |
| `POST` | `/me/products/ai-confirm` |
| `PUT` | `/me/products/:productId` |
| `DELETE` | `/me/products/:productId` |
| `GET` | `/me/collections` |
| `POST` | `/me/collections` |
| `DELETE` | `/me/collections/:id` |
| `POST` | `/me/products/:productId/suggest-description` |
| `GET` | `/me/delivery` |
| `PUT` | `/me/delivery` |
| `PUT` | `/me/agents` |
| `GET` | `/me/orders` |
| `GET` | `/me/analytics` |
| `POST` | `/me/orders/:id/accept` |
| `POST` | `/me/orders/:id/reject` |
| `POST` | `/me/orders/:id/ship` |
| `POST` | `/me/orders/:id/deliver` |
| `POST` | `/me/orders/:id/fulfill` |
| `GET` | `/me/refunds` |
| `POST` | `/me/orders/:id/refunds/:refundId/resolve` |
| `GET` | `/public/directory` |
| `GET` | `/public/:slug` |
| `GET` | `/public/:slug/agent-manifest.json` |
| `POST` | `/public/:slug/orders` |
| `GET` | `/public/:slug/orders/:orderId` |
| `POST` | `/me/search/reindex` |
| `POST` | `/me/media` |
| `GET` | `/me/mcp-connectors` |
| `POST` | `/me/mcp-connectors` |
| `POST` | `/me/mcp-connectors/revoke-all` |
| `DELETE` | `/me/mcp-connectors/:id` |

### `storePage.routes.ts` (5)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/assets/:file` |
| `GET` | `/:slug/theme.css` |
| `GET` | `/:slug/og.svg` |
| `GET` | `/:slug/manifest.webmanifest` |
| `GET` | `/:slug` |

### `studioPage.routes.ts` (2)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/assets/:file` |
| `GET` | `/` |

### `webAppPage.routes.ts` (2)

| Método | Ruta |
| :--- | :--- |
| `GET` | `/` |
| `GET` | `/{*splat}` |

### `webhook.routes.ts` (6)

| Método | Ruta |
| :--- | :--- |
| `POST` | `/360pay` |
| `POST` | `/didit` |
| `POST` | `/360pay/pay` |
| `POST` | `/360pay/pay-order` |
| `POST` | `/openpay` |
| `POST` | `/openpay/pay` |
