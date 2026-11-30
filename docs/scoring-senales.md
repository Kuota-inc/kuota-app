# Señales del score

El score (300–900) lo calcula siempre el servidor (`backend/src/services/scoring.service.ts`); el teléfono solo aporta hechos,
nunca puntos. Catálogo vigente:

| Señal | Puntos | De dónde sale | Anti-abuso |
|---|---|---|---|
| Puntualidad en cuotas | 0–200 | Cuotas pagadas antes de su vencimiento | Solo cuenta lo que el servidor registró al cobrar |
| Regularidad de ventas | 0–150 | Semanas con ventas verificadas (12 últimas) | Solo ventas verificadas |
| Diversidad de pagadores | 0–100 | Clientes distintos en ventas verificadas | 10 puntos por cliente, tope 100 |
| Estabilidad de ubicación | 0–50 | Dirección o distrito registrados | — (la ubicación en cada venta, APK-009, sigue pendiente de consentimiento) |
| Identidad verificada | 0–100 | KYC aprobado | — |
| SUNAT activo y habido | 0–80 | Padrón SUNAT por RUC | — |
| Formalización | 0–70 | Tipo de contribuyente | — |
| Abonos capturados | 0–50 | **Días distintos** (60 últimos) con algún abono Yape/Plin capturado por el celular: 5 por día | Se cuenta por día, no por aviso: repetir avisos no suma |

`POST /credit/scoring/signals` acepta solo `NOTIFICATION_READ`, `APP_OPEN`, `SALE_REGISTERED` y `LOCATION_SHARED`; cada
una con puntos fijos y una sola vez por referencia.

Pendiente: uso de la app y antigüedad del dispositivo (necesitan definir qué se mide y con qué consentimiento).
