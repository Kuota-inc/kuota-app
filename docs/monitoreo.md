# Monitoreo operativo

`GET /api/v1/internal/ops/health` (token de administrador) resume en una sola llamada lo que operaciones debe vigilar. Solo lee; no cambia datos. Responde 200 con el detalle; con `?strict=1` responde **503 si hay una alerta crítica**, para conectarlo a un monitor de disponibilidad (UptimeRobot, Better Stack, el health check de Railway) que avise por correo o WhatsApp sin interpretar el cuerpo.

## Qué revisa
| Alerta | Severidad | Cuándo salta |
|---|---|---|
| `RECONCILIATION_NEVER_RAN` | Crítica | No hay ninguna conciliación registrada |
| `RECONCILIATION_STALE` | Crítica | La última tiene más de 30 h (el cron diario falló) |
| `RECONCILIATION_EXCEPTIONS` | Aviso | La última dejó excepciones por revisar |
| `CAPTURED_NOT_CREDITED` | Crítica | 360pay capturó un cobro que Kuota rechazó (monto distinto, link vencido…): el dinero existe y no se abonó |
| `WEBHOOKS_REJECTED` | Aviso | 5 o más webhooks rechazados en 24 h |
| `WEBHOOK_BAD_SIGNATURE` | Aviso | 3 o más firmas inválidas en 24 h (secreto mal puesto o ataque) |
| `RISK_REVIEWS_STALE` | Aviso | Revisiones de riesgo sin resolver por más de 24 h (el comercio espera su cobro) |

Los umbrales están en `OPS_THRESHOLDS` (`backend/src/services/opsHealth.ts`). La respuesta incluye conteos de webhooks de las últimas 24 h por estado y por motivo, nunca el cuerpo de los eventos ni datos personales.

## Cómo conectarlo
1. Cron diario que llame `POST /api/v1/internal/reconciliation/scheduled` (ya existe).
2. Monitor externo cada 5–15 min sobre `GET /api/v1/internal/ops/health?strict=1` con el encabezado `Authorization: Bearer <ADMIN_TOKEN>`.

## Reintentos y cola de errores
- Los webhooks de 360pay y Didit son idempotentes por `event_id`: reintentarlos no duplica nada. Un rechazo queda registrado con su motivo en `webhook_events`; no se reprocesa solo, porque un cobro capturado y rechazado exige decisión humana (devolver o abonar).
- La conciliación se puede volver a correr a mano con `POST /internal/reconciliation/run`.

## Lo que todavía no se vigila
- **Desembolsos (payouts) atascados:** no existen hasta integrar 360 Pay; la respuesta lo declara en `not_monitored`.
- Aviso automático (correo/WhatsApp/Slack) desde Kuota: hoy depende del monitor externo; falta definir el canal.
