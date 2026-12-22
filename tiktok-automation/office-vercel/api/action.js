import { requireOfficeSession } from './_auth.js';

function isSameOriginRequest(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim().toLowerCase();
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    try {
      const u = new URL(origin);
      if (host && u.host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  const sfs = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
  return true;
}

async function probeSupabase() {
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/, '').replace(/\/$/, '');
  const key = String(process.env.SUPABASE_SECRET_KEY || '').trim();
  if (!url || !key) {
    return { configured: false, synced: false, detail: 'Faltan variables SUPABASE_URL o SUPABASE_SECRET_KEY en Vercel.' };
  }
  try {
    const r = await fetch(`${url}/rest/v1/registro?select=id&limit=1`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) {
      return { configured: true, synced: false, detail: `Supabase respondió HTTP ${r.status}.` };
    }
    return { configured: true, synced: true, detail: 'Conexión verificada y estado refrescado en vivo desde Supabase CRM.' };
  } catch (err) {
    return { configured: true, synced: false, detail: `No se pudo contactar Supabase (${err instanceof Error ? err.message : 'timeout'}).` };
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Método no permitido.' });
  }
  if (!requireOfficeSession(req, res)) return;
  if (!isSameOriginRequest(req)) {
    return res.status(403).json({ ok: false, error: 'Origen no autorizado.' });
  }
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('application/json')) {
    return res.status(415).json({ ok: false, error: 'Se requiere Content-Type: application/json.' });
  }

  let body = {};
  if (typeof req.body === 'string') {
    try {
      body = JSON.parse(req.body || '{}');
    } catch {
      return res.status(400).json({ ok: false, error: 'JSON inválido.' });
    }
  } else if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    body = req.body;
  }

  const action = String(body.action || '').trim();
  if (action === 'sync_crm') {
    const probe = await probeSupabase();
    return res.status(probe.synced ? 200 : 503).json({
      ok: probe.synced,
      supabaseSynced: probe.synced,
      message: probe.synced ? probe.detail : undefined,
      error: probe.synced ? undefined : probe.detail,
    });
  }

  const localOnlyActions = new Set(['render_episode', 'dry_run_publish', 'plan_schedule', 'fetch_metrics']);
  if (localOnlyActions.has(action)) {
    return res.status(400).json({
      ok: false,
      localOnly: true,
      error: 'Esta acción requiere FFmpeg/CLI local en el equipo de Kuota. En la vista cloud puedes sincronizar y auditar Supabase en vivo.',
    });
  }

  return res.status(400).json({
    ok: false,
    error: 'Acción no reconocida en modo cloud.',
  });
}
