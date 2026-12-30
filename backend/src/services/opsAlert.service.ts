// Alertas operativas hacia el webhook de operaciones (KUOTA_OPS_ALERT_WEBHOOK_URL).
// Nunca lanza excepciones hacia el flujo principal de pagos o mensajería.

export interface OpsAlertPayload {
  event: string;
  severity: 'warning' | 'critical';
  service?: string;
  message: string;
  details?: Record<string, unknown>;
}

export function opsAlertWebhookUrl(): string {
  return (process.env.KUOTA_OPS_ALERT_WEBHOOK_URL || process.env.OPS_ALERT_WEBHOOK_URL || '').trim();
}

export async function sendOpsAlert(payload: OpsAlertPayload): Promise<boolean> {
  const body = {
    ts: new Date().toISOString(),
    app: 'kuota-backend',
    ...payload
  };
  console.warn(JSON.stringify({ level: payload.severity === 'critical' ? 'error' : 'warn', kind: 'ops_alert', ...body }));

  const url = opsAlertWebhookUrl();
  if (!url) return false;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000)
    });
    return res.ok;
  } catch {
    return false;
  }
}
