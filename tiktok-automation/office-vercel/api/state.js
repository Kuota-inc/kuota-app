import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { requireOfficeSession } from './_auth.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_PATH = path.join(HERE, 'crm-snapshot.json');

function normTitle(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeHttps(raw) {
  const s = String(raw || '').trim();
  if (!/^https:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function toLima(iso) {
  if (!iso) return null;
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleString('es-PE', {
      timeZone: 'America/Lima',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return null;
  }
}

async function fetchSupabaseLive() {
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/, '').replace(/\/$/, '');
  const key = String(process.env.SUPABASE_SECRET_KEY || '').trim();
  if (!url || !key) return null;

  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const signal = AbortSignal.timeout(8000);

  let regRes = await fetch(
    `${url}/rest/v1/registro?select=id,tipo,titulo,estado,url,responsable,updated_at,publicado_at,programado_para&order=updated_at.desc&limit=500`,
    { headers, signal },
  );
  if (!regRes.ok && regRes.status === 400) {
    regRes = await fetch(
      `${url}/rest/v1/registro?select=id,tipo,titulo,estado,url,responsable,updated_at&order=updated_at.desc&limit=500`,
      { headers, signal: AbortSignal.timeout(8000) },
    );
  }
  if (!regRes.ok) {
    throw new Error(`Supabase registro HTTP ${regRes.status}`);
  }

  let metricas = [];
  try {
    const metRes = await fetch(
      `${url}/rest/v1/metricas?select=item_id,fecha,vistas,likes,comentarios,compartidos,guardados&order=fecha.desc&limit=500`,
      { headers, signal: AbortSignal.timeout(8000) },
    );
    if (metRes.ok) {
      const parsed = await metRes.json();
      if (Array.isArray(parsed)) metricas = parsed;
    }
  } catch {
    // Métricas opcionales: no tumbar el estado principal del CRM
  }

  const registro = await regRes.json();
  if (!Array.isArray(registro)) {
    throw new Error('Respuesta inválida de Supabase registro');
  }
  return { registro, metricas };
}

export default async function handler(req, res) {
  if (!requireOfficeSession(req, res)) return;
  res.setHeader('Cache-Control', 'no-store');

  let snap = {
    episodes: [],
    summary: { total: 0, published: 0, rendered: 0, covers: 0, scheduled: 0, scripts: 0, ideas: 0 },
  };
  try {
    if (fs.existsSync(SNAPSHOT_PATH)) {
      snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    }
  } catch {
    // Fallback al snapshot vacío si el archivo no pudo leerse
  }

  let supabaseConnected = false;
  let liveNote = 'Snapshot local sincronizado de Kuota Growth HQ.';
  const episodes = (snap.episodes || []).map((ep) => ({
    ...ep,
    url: safeHttps(ep.url),
    videoUrlLocal: null,
    contactSheetUrlLocal: null,
  }));

  try {
    const live = await fetchSupabaseLive();
    if (live) {
      supabaseConnected = true;
      const vidRows = (live.registro || []).filter((r) => r && r.tipo === 'video');
      const ideasCount = (live.registro || []).filter((r) => r && (r.tipo === 'consejo' || r.tipo === 'noticia')).length;
      const metById = Object.create(null);
      for (const m of live.metricas || []) {
        if (m && m.item_id && !metById[m.item_id]) metById[m.item_id] = m;
      }

      const matchedIds = new Set();
      for (const ep of episodes) {
        const key = normTitle(ep.title);
        if (!key) continue;
        const match = vidRows.find((r) => {
          const rt = normTitle(r.titulo);
          if (!rt) return false;
          return rt === key || (key.length >= 6 && rt.startsWith(key)) || (rt.length >= 6 && key.startsWith(rt));
        });
        if (match) {
          if (match.id != null) matchedIds.add(match.id);
          const cleanUrl = safeHttps(match.url);
          if (cleanUrl) ep.url = cleanUrl;
          if (match.estado) ep.status = match.estado;
          if (match.estado === 'Publicado') {
            const pubIso = match.publicado_at || (!ep.publishedAtLima ? match.updated_at : null);
            if (pubIso) {
              ep.publishedAt = pubIso;
              ep.publishedAtLima = toLima(pubIso) || ep.publishedAtLima;
            }
          } else if (match.programado_para) {
            ep.scheduledAt = match.programado_para;
            ep.scheduledAtLima = toLima(match.programado_para) || ep.scheduledAtLima;
          }
        }
        const idMatch = String(ep.url || '').match(/\/video\/(\d+)/);
        if (idMatch && metById[idMatch[1]]) {
          ep.itemId = idMatch[1];
          ep.views = metById[idMatch[1]].vistas ?? ep.views;
          ep.likes = metById[idMatch[1]].likes ?? ep.likes;
        }
      }

      // Agregar videos nuevos creados en Supabase que aún no existían en el snapshot estático
      let nextNum = episodes.reduce((mx, e) => Math.max(mx, Number(e.num) || 0), 0);
      for (const r of vidRows) {
        if (r.id != null && matchedIds.has(r.id)) continue;
        const title = String(r.titulo || '').trim();
        if (!title) continue;
        nextNum += 1;
        const cleanUrl = safeHttps(r.url);
        const idMatch = String(cleanUrl || '').match(/\/video\/(\d+)/);
        const met = idMatch ? metById[idMatch[1]] : null;
        const isPub = r.estado === 'Publicado';
        episodes.push({
          num: nextNum,
          slug: normTitle(title).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `video-${nextNum}`,
          title,
          status: r.estado || 'Pendiente',
          hasScript: true,
          hasRender: ['Renderizado', 'Programado', 'Publicado'].includes(r.estado),
          hasCover: false,
          sizeMb: null,
          publishedAt: isPub ? (r.publicado_at || r.updated_at || null) : null,
          publishedAtLima: isPub ? toLima(r.publicado_at || r.updated_at) : null,
          scheduledAt: !isPub ? (r.programado_para || null) : null,
          scheduledAtLima: !isPub ? toLima(r.programado_para) : null,
          gapMinutesFromPrev: null,
          url: cleanUrl,
          itemId: idMatch ? idMatch[1] : null,
          views: met?.vistas ?? null,
          likes: met?.likes ?? null,
          coverUrlLocal: null,
          videoUrlLocal: null,
          contactSheetUrlLocal: null,
        });
      }

      const renderedCount = episodes.filter((e) => e.hasRender || ['Renderizado', 'Programado', 'Publicado'].includes(e.status)).length;
      const coversCount = episodes.filter((e) => e.hasCover).length;
      const scheduledCount = episodes.filter((e) => e.status !== 'Publicado' && (e.status === 'Programado' || Boolean(e.scheduledAtLima))).length;

      snap.summary = {
        ...(snap.summary || {}),
        total: episodes.length,
        published: episodes.filter((e) => e.status === 'Publicado').length,
        rendered: renderedCount,
        covers: coversCount,
        scheduled: scheduledCount,
        scripts: episodes.filter((e) => e.hasScript !== false).length,
        ideas: Math.max(ideasCount, snap.summary?.ideas || 0),
      };
      liveNote = `Supabase CRM en vivo (${vidRows.length} videos · ${live.metricas?.length || 0} fotos de métricas).`;
      snap.updatedAt = new Date().toISOString();
      snap.updatedAtLima = toLima(snap.updatedAt);
    }
  } catch (err) {
    liveNote = `Modo snapshot (Supabase temporalmente no disponible: ${err instanceof Error ? err.message : 'red'}).`;
  }

  const totalEps = snap.summary?.total || episodes.length;
  const renderedEps = snap.summary?.rendered || episodes.filter((e) => e.hasRender).length;
  const publishedEps = snap.summary?.published || episodes.filter((e) => e.status === 'Publicado').length;
  const scheduledEps = snap.summary?.scheduled || episodes.filter((e) => e.status !== 'Publicado' && Boolean(e.scheduledAtLima)).length;

  res.status(200).json({
    ...snap,
    episodes,
    supabaseEnvExists: supabaseConnected,
    cloudMode: true,
    activeJobs: {},
    externalSessions: [{ source: 'vercel-cloud', project: 'kuota-growth-hq', lastSeenMs: Date.now() }],
    activityLog: [
      { ts: new Date().toISOString(), agent: 'kuota-crm', level: supabaseConnected ? 'ok' : 'warn', msg: liveNote },
      { ts: new Date().toISOString(), agent: 'kuota-tiktok-publisher', level: 'ok', msg: `Cuenta @kuota.pro: ${publishedEps}/${totalEps} publicados · ${renderedEps}/${totalEps} renderizados.` },
      { ts: new Date().toISOString(), agent: 'kuota-scheduler', level: 'info', msg: `Cronograma America/Lima: ${scheduledEps} pendientes en franjas pico (09:15 · 12:35 · 22:15).` },
    ],
  });
}
