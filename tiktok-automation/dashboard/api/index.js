// Dashboard del registro de contenidos Kuota (blog, redes, equipo, oficina y Feature Tracker).
// Lee Supabase en el servidor con la clave secreta (nunca llega al navegador) y protege la página con cookie HttpOnly HMAC-SHA256.
const crypto = require("crypto");
const FEATURES_TRACKER = require("./features-tracker.json");

const DAYS = 30;
const MAX_FORM_BYTES = 64 * 1024;

const same = (a, b) => {
  const k = crypto.randomBytes(32);
  const da = crypto.createHmac("sha256", k).update(String(a)).digest();
  const db = crypto.createHmac("sha256", k).update(String(b)).digest();
  return crypto.timingSafeEqual(da, db);
};

const sign = (exp, key) => {
  const derived = crypto.createHash("sha256").update("kt-session-v1:" + key).digest();
  return crypto.createHmac("sha256", derived).update("kt:" + exp).digest("base64url");
};

const session = (req, key) => {
  const c = (req.headers.cookie || "").split(/;\s*/).find(s => s.startsWith("kt_session="));
  const [exp, sig] = (c ? c.slice(11) : "").split(".");
  return Number(exp) > Date.now() && Boolean(sig) && same(sig, sign(exp, key));
};

const cookie = (value, maxAge) => `kt_session=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;

function isSameOriginPost(req) {
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").trim().toLowerCase();
  const origin = String(req.headers.origin || "").trim();
  if (origin) {
    try {
      const u = new URL(origin);
      if (host && u.host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  const sfs = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (sfs && sfs !== "same-origin" && sfs !== "none") return false;
  return true;
}

async function form(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  let raw = "";
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > MAX_FORM_BYTES) throw Object.assign(new Error("Payload too large"), { status: 413 });
    raw = req.body.toString("utf8");
  } else if (typeof req.body === "string") {
    if (Buffer.byteLength(req.body, "utf8") > MAX_FORM_BYTES) throw Object.assign(new Error("Payload too large"), { status: 413 });
    raw = req.body;
  } else {
    let total = 0;
    const chunks = [];
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > MAX_FORM_BYTES) throw Object.assign(new Error("Payload too large"), { status: 413 });
      chunks.push(buf);
    }
    raw = Buffer.concat(chunks).toString("utf8");
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function html(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

function text(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

function redirect(res, location, setCookie) {
  res.statusCode = 303;
  res.setHeader("Cache-Control", "no-store");
  if (setCookie) res.setHeader("Set-Cookie", setCookie);
  res.setHeader("Location", location);
  res.end();
}

module.exports = async (req, res) => {
  const SUPABASE_URL = String(process.env.SUPABASE_URL || "").trim().replace(/\/rest\/v1\/?$/, "").replace(/\/$/, "");
  const SUPABASE_SECRET_KEY = String(process.env.SUPABASE_SECRET_KEY || "").trim();
  const KEY = String(process.env.DASHBOARD_PASSWORD || "").trim();

  const reqUrl = new URL(req.url || "/", "http://x");
  if (req.method === "GET" && reqUrl.pathname === "/api/health") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.end(JSON.stringify({
      status: "ok",
      app: "kuota-contenido",
      version: FEATURES_TRACKER.version,
      features: Array.isArray(FEATURES_TRACKER.features) ? FEATURES_TRACKER.features.length : 0,
      supabaseConfigured: Boolean(SUPABASE_URL && SUPABASE_SECRET_KEY),
      authConfigured: Boolean(KEY),
    }));
  }

  if (!KEY) {
    return text(res, 503, "Falta configurar DASHBOARD_PASSWORD en Vercel.");
  }

  const db = (query, { headers, ...init } = {}, table = "registro") => {
    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
      return Promise.reject(new Error("Supabase no configurado"));
    }
    return fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
      ...init,
      signal: AbortSignal.timeout(8000),
      headers: {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        ...headers,
      },
    });
  };

  if (req.method === "POST") {
    if (!isSameOriginPost(req)) {
      return text(res, 403, "Origen no autorizado.");
    }
    let f;
    try {
      f = await form(req);
    } catch (err) {
      return text(res, err && err.status === 413 ? 413 : 400, "Solicitud inválida.");
    }
    if (f.action === "logout") {
      return redirect(res, "/", cookie("", 0));
    }
    if (f.action === "publicar") {
      if (!session(req, KEY)) return html(res, 401, LOGIN.replace("__ERROR__", ""));
      const url = String(f.url || "").trim();
      if (!/^\d+$/.test(String(f.id || "")) || !/^https:\/\/\S+$/.test(url)) {
        return text(res, 400, "El enlace debe empezar con https://");
      }
      const nowIso = new Date().toISOString();
      const limaH = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Lima", hour: "2-digit", hour12: false }).format(new Date())) % 24;
      try {
        let u = await db(`id=eq.${f.id}&tipo=eq.video`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ estado: "Publicado", url, publicado_at: nowIso, hora_lima: limaH }),
        });
        if (!u.ok && u.status === 400) {
          u = await db(`id=eq.${f.id}&tipo=eq.video`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ estado: "Publicado", url }),
          });
        }
        if (!u.ok) return text(res, 502, `Supabase respondió HTTP ${u.status}`);
      } catch (err) {
        return text(res, 502, `No se pudo actualizar Supabase: ${err instanceof Error ? err.message : "timeout"}`);
      }
      return redirect(res, "/#video");
    }

    const submitted = String(f.password || "").trim();
    if (!same(submitted, KEY)) {
      return html(res, 401, LOGIN.replace("__ERROR__", '<p class="err" role="alert"><span aria-hidden="true">⚠</span><span>Contraseña incorrecta. Verifica la clave del equipo Kuota.</span></p>'));
    }
    const exp = Date.now() + DAYS * 864e5;
    return redirect(res, "/", cookie(`${exp}.${sign(exp, KEY)}`, DAYS * 86400));
  }

  if (!session(req, KEY)) return html(res, 401, LOGIN.replace("__ERROR__", ""));

  if (reqUrl.searchParams.get("features") !== null) {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.end(JSON.stringify(FEATURES_TRACKER, null, 2));
  }

  const id = reqUrl.searchParams.get("detalle");
  if (id !== null) {
    try {
      const d = /^\d+$/.test(id) ? await db(`id=eq.${id}&select=detalle`) : null;
      const parsed = d && d.ok ? await d.json() : [];
      const [row] = Array.isArray(parsed) ? parsed : [];
      return text(res, row ? 200 : 404, row?.detalle || "Esta idea no tiene investigación guardada.");
    } catch {
      return text(res, 502, "No se pudo consultar el detalle en Supabase.");
    }
  }

  // Consulta resiliente a Supabase: si hay fallo de red o timeout, degraded mode permite usar Features, Equipo y Oficina sin caer en 502.
  let registro = [];
  let fotos = [];
  let cuenta = [];
  let dbStatus = { ok: true, note: "En vivo desde Supabase" };

  try {
    let r = await db("select=id,idea_id,tipo,pilar,titulo,estado,con_imagen,responsable,url,fuente,updated_at,publicado_at,hora_lima,programado_para&order=updated_at.desc");
    if (!r.ok && r.status === 400) {
      r = await db("select=id,idea_id,tipo,pilar,titulo,estado,con_imagen,responsable,url,fuente,updated_at&order=updated_at.desc");
    }
    if (!r.ok) {
      dbStatus = { ok: false, note: `Supabase respondió HTTP ${r.status} · mostrando módulos locales` };
    } else {
      const parsed = await r.json();
      registro = Array.isArray(parsed) ? parsed : [];
    }
  } catch (err) {
    dbStatus = { ok: false, note: `Supabase no disponible (${err instanceof Error ? err.message : "red"}) · módulos locales activos` };
  }

  if (dbStatus.ok) {
    const safeRows = async (query, table) => {
      try {
        const q = await db(query, {}, table);
        if (!q.ok) return [];
        const parsed = await q.json();
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    [fotos, cuenta] = await Promise.all([
      safeRows("select=*&order=fecha.desc&limit=500", "metricas"),
      safeRows("select=*&order=fecha.desc&limit=60", "metricas_cuenta"),
    ]);
  }

  const json = v => JSON.stringify(v).replace(/</g, "\\u003c");
  html(
    res,
    200,
    PAGE
      .replace("__DATA__", () => json(registro))
      .replace("__FOTOS__", () => json(fotos))
      .replace("__CUENTA__", () => json(cuenta))
      .replace("__FEATURES__", () => json(FEATURES_TRACKER))
      .replace("__DB_STATUS__", () => json(dbStatus)),
  );
};

const LOGIN = `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Entrar · Kuota Contenido</title><meta name="robots" content="noindex, nofollow">
<link rel="icon" type="image/png" href="/favicon.png"><link rel="apple-touch-icon" href="/favicon.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Plus+Jakarta+Sans:wght@600;700&display=swap" rel="stylesheet">
<style>
:root{--white:#FFFEFF;--lavender:#E6EDFD;--periwinkle:#AFC5F6;--persian:#1A3BB0;--prussian:#0B2545;--muted:#4A5F7E;--danger:#B91C1C;--font-d:"Plus Jakarta Sans",system-ui,sans-serif;--font-b:"Inter",system-ui,sans-serif}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--lavender);color:var(--prussian);font:400 14px/1.6 var(--font-b);-webkit-font-smoothing:antialiased}
nav{height:60px;display:flex;align-items:center;justify-content:space-between;padding:0 24px;background:var(--white);border-bottom:1px solid var(--periwinkle)}
.brand{display:flex;align-items:center;gap:10px;font:700 15px/20px var(--font-d);color:var(--prussian)}
.brand img{width:30px;height:30px;border-radius:9px}
main{flex:1;display:flex;align-items:center;justify-content:center;padding:32px 20px}
.card{width:100%;max-width:420px;padding:34px 28px 28px;border:1px solid var(--periwinkle);border-radius:24px;background:var(--white);box-shadow:0 2px 8px rgba(11,37,69,.06)}
.badge{display:inline-flex;align-items:center;padding:4px 12px;border-radius:9999px;background:var(--lavender);border:1px solid var(--periwinkle);color:var(--persian);font:600 12px/16px var(--font-d);margin-bottom:14px}
h1{font:700 28px/1.2 var(--font-d);letter-spacing:-.01em;margin:0 0 8px;color:var(--prussian)}
p.lead{color:var(--muted);font-size:14px;margin:0 0 24px}
label{display:block;font:600 13px/16px var(--font-d);color:var(--prussian);margin-bottom:8px}
input{width:100%;height:52px;padding:0 16px;font:400 16px var(--font-b);color:var(--prussian);background:var(--white);border:1px solid var(--periwinkle);border-radius:16px}
input:focus{outline:none;border:2px solid var(--persian);padding:0 15px}
button{margin-top:20px;width:100%;height:56px;padding:0 24px;border-radius:9999px;border:0;cursor:pointer;background:var(--persian);color:var(--white);font:600 16px/20px var(--font-d);transition:opacity .15s ease}
button:hover{opacity:.92}
button:focus-visible{outline:3px solid var(--periwinkle);outline-offset:2px}
.err{margin:12px 0 0;padding:10px 14px;border-radius:14px;background:#FEF2F2;border:1px solid #FCA5A5;color:var(--danger);font-size:13px;display:flex;gap:8px;align-items:flex-start}
.foot{margin-top:20px;padding-top:14px;border-top:1px solid var(--lavender);text-align:center;font-size:12px;color:var(--muted)}
.foot a{color:var(--persian);text-decoration:none;font-weight:600;margin:0 8px}
.foot a:hover{text-decoration:underline}
</style></head><body>
<nav><span class="brand"><img src="/favicon.png" alt="Kuota">Kuota · Contenido &amp; CRM</span><a href="https://kuota.pro/" style="color:var(--persian);text-decoration:none;font:600 13px var(--font-d)">kuota.pro ↗</a></nav>
<main><form class="card" method="post" action="/">
 <span class="badge">Acceso interno</span>
 <h1>Tracking de contenidos</h1>
 <p class="lead">Ingresa con la contraseña del equipo de Kuota para gestionar el calendario, métricas y Feature Tracker.</p>
 <label for="password">Contraseña del equipo</label>
 <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
 __ERROR__
 <button type="submit">Entrar al panel</button>
 <div class="foot">
  <a href="https://kuota-growth-office.vercel.app/" target="_blank" rel="noopener noreferrer">Growth Office</a>
  <a href="https://kuota-studio.vercel.app/studio" target="_blank" rel="noopener noreferrer">Studio</a>
  <a href="https://auditoria-archify.vercel.app/" target="_blank" rel="noopener noreferrer">Archify</a>
 </div>
</form></main>
</body></html>`;

const PAGE = `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tracking de contenidos · Kuota</title><meta name="robots" content="noindex, nofollow">
<link rel="icon" type="image/png" href="/favicon.png"><link rel="apple-touch-icon" href="/favicon.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Plus+Jakarta+Sans:wght@600;700&display=swap" rel="stylesheet">
<style>
:root{
 --white:#FFFEFF;--lavender:#E6EDFD;--periwinkle:#AFC5F6;--persian:#1A3BB0;--prussian:#0B2545;--muted:#4A5F7E;
 --ok:#15803D;--ok-bg:#ECFDF5;--warn:#B45309;--warn-bg:#FFFBEB;--err:#B91C1C;--err-bg:#FEF2F2;
 --font-d:"Plus Jakarta Sans",system-ui,sans-serif;--font-b:"Inter",system-ui,sans-serif;
 --shadow-card:0 2px 8px rgba(11,37,69,.06);--shadow-float:0 8px 24px rgba(11,37,69,.12);--ease:cubic-bezier(.4,0,.2,1)
}
*{box-sizing:border-box}
body{margin:0;background:var(--lavender);color:var(--prussian);font:400 14px/1.6 var(--font-b);-webkit-font-smoothing:antialiased;overflow-x:hidden}
.container{max-width:1280px;margin:0 auto;padding:0 20px}
nav{position:sticky;top:0;z-index:40;min-height:64px;display:flex;align-items:center;background:var(--white);border-bottom:1px solid var(--periwinkle)}
nav .container{width:100%;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding-top:8px;padding-bottom:8px}
.brand{display:inline-flex;align-items:center;gap:10px;font:700 15px/20px var(--font-d);color:var(--prussian);white-space:nowrap}
.brand img{width:30px;height:30px;border-radius:9px}
.eco-nav{display:flex;align-items:center;gap:4px;overflow-x:auto;max-width:100%;scrollbar-width:none}
.eco-nav::-webkit-scrollbar{display:none}
.eco-link{display:inline-flex;align-items:center;min-height:36px;padding:0 12px;border-radius:9999px;font:600 13px var(--font-d);color:var(--muted);text-decoration:none;white-space:nowrap;transition:background .15s var(--ease),color .15s var(--ease)}
.eco-link:hover{background:var(--lavender);color:var(--prussian)}
.eco-link.active{background:var(--persian);color:var(--white)}
.navr{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.navr form{margin:0}
.status{display:inline-flex;align-items:center;gap:7px;font:600 12px/16px var(--font-d);color:var(--ok);background:var(--ok-bg);border:1px solid #BBF7D0;border-radius:9999px;padding:5px 12px;white-space:nowrap}
.status.warn{color:var(--warn);background:var(--warn-bg);border-color:#FDE68A}
.status i{width:7px;height:7px;border-radius:50%;background:currentColor}
.out{cursor:pointer;min-height:36px;padding:0 14px;border-radius:9999px;border:1px solid var(--periwinkle);background:var(--white);font:600 13px var(--font-d);color:var(--prussian);transition:background .15s var(--ease)}
.out:hover{background:var(--lavender);border-color:var(--persian)}
.out:focus-visible,.tabs button:focus-visible,.ft-btn:focus-visible,a:focus-visible,.node:focus-visible,.vid:focus-visible,.close:focus-visible{outline:2px solid var(--persian);outline-offset:2px}
.degraded-banner{margin-top:16px;padding:12px 16px;border-radius:16px;background:var(--warn-bg);border:1px solid #FDE68A;color:var(--warn);font-size:13px;font-weight:500;display:flex;align-items:center;gap:10px}
header{padding:32px 0 24px}
.hero-card{background:var(--persian);color:var(--white);border-radius:28px;padding:28px 32px;display:flex;justify-content:space-between;align-items:flex-end;gap:20px;flex-wrap:wrap;box-shadow:var(--shadow-card)}
.eyebrow{font:600 12px/16px var(--font-d);letter-spacing:.04em;text-transform:uppercase;color:#AFC5F6;margin:0 0 8px}
h1{font:700 36px/1.12 var(--font-d);letter-spacing:-.02em;margin:0 0 8px;color:var(--white)}
.lead{font:400 15px/1.5 var(--font-b);color:#E6EDFD;max-width:600px;margin:0}
.hero-cta{display:inline-flex;align-items:center;gap:8px;min-height:48px;padding:0 22px;border-radius:9999px;background:var(--white);color:var(--persian);font:700 14px var(--font-d);text-decoration:none;white-space:nowrap}
.hero-cta:hover{opacity:.93}
.bar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:14px;margin:0 0 22px}
.tabs{display:flex;gap:4px;padding:5px;background:var(--white);border:1px solid var(--periwinkle);border-radius:9999px;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;box-shadow:var(--shadow-card)}
.tabs::-webkit-scrollbar{display:none}
.tabs button{flex-shrink:0;cursor:pointer;min-height:44px;padding:0 18px;border:0;border-radius:9999px;background:transparent;font:600 14px/20px var(--font-d);color:var(--muted);white-space:nowrap;transition:background .15s var(--ease),color .15s var(--ease)}
.tabs button:hover{color:var(--prussian);background:var(--lavender)}
.tabs button[aria-selected=true]{background:var(--persian);color:var(--white)}
.filters{display:flex;flex-wrap:wrap;gap:8px}
.filters input,.filters select{height:44px;padding:0 14px;font:400 14px/20px var(--font-b);color:var(--prussian);background:var(--white);border:1px solid var(--periwinkle);border-radius:16px}
.filters input{width:230px}.filters input::placeholder{color:var(--muted)}
.filters input:focus,.filters select:focus{outline:none;border:2px solid var(--persian);padding:0 13px}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:24px}
.metric{padding:20px 22px;background:var(--white);border:1px solid var(--periwinkle);border-radius:24px;box-shadow:var(--shadow-card)}
.metric span{display:block;font:600 13px/16px var(--font-d);color:var(--muted);margin-bottom:8px}
.metric b{display:block;font:700 34px/1.05 var(--font-d);letter-spacing:-.02em;color:var(--prussian);font-variant-numeric:tabular-nums}
.frame{border:1px solid var(--periwinkle);border-radius:24px;background:var(--white);overflow:hidden;box-shadow:var(--shadow-card)}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
table{width:100%;border-collapse:collapse;min-width:760px}
th{font:600 12px/16px var(--font-d);color:var(--muted);text-align:left;padding:16px 18px 12px;border-bottom:1px solid var(--periwinkle);background:#F5F8FF}
td{padding:14px 18px;border-bottom:1px solid var(--lavender);vertical-align:top;color:var(--prussian)}
tbody tr:last-child td{border-bottom:0}
tbody tr:hover{background:#F7FAFF}
td.t{max-width:480px;font-weight:500;color:var(--prussian)}
.dim{color:var(--muted)}
.pill{display:inline-flex;align-items:center;gap:7px;padding:4px 11px;border-radius:9999px;border:1px solid var(--periwinkle);background:var(--lavender);font:600 12px/16px var(--font-d);color:var(--prussian);white-space:nowrap}
.pill i{width:7px;height:7px;border-radius:50%;background:var(--muted)}
.s-investigado i,.s-guion i{background:#D97706}.s-renderizado i{background:#0284C7}.s-programado i,.s-enprogreso i{background:#D97706}.s-borrador i{background:#4A5F7E}.s-redactado i,.s-planificado i{background:var(--persian)}.s-subido i,.s-publicado i,.s-produccion i{background:var(--ok)}
.ft-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:20px}
.ft-meta{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.ft-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.ft-btn{min-height:44px;padding:0 16px;cursor:pointer;font:600 13px var(--font-d);color:var(--persian);background:var(--white);border:1px solid var(--periwinkle);border-radius:9999px;transition:all .15s var(--ease)}
.ft-btn:hover{background:var(--persian);color:var(--white);border-color:var(--persian)}
.ft-sub{display:block;margin-top:4px;font-size:12.5px;font-weight:400;line-height:1.45;color:var(--muted)}
.ft-code{font:600 12px/16px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--persian)}
.pricing-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px;margin-bottom:22px}
.plan-card{background:var(--white);border:1px solid var(--periwinkle);border-radius:24px;padding:20px;box-shadow:var(--shadow-card);display:flex;flex-direction:column;gap:8px}
.plan-card.featured{background:var(--persian);color:var(--white);border-color:var(--persian)}
.plan-card h3{margin:0;font:700 18px var(--font-d)}
.plan-price{font:700 28px/1.1 var(--font-d);letter-spacing:-.02em}
.plan-card.featured .dim{color:#E6EDFD}
.plan-meta{font-size:13px;line-height:1.5;color:var(--muted)}
.plan-card.featured .plan-meta{color:#E6EDFD}
.office-wrap{border:1px solid var(--periwinkle);border-radius:24px;background:var(--white);padding:20px;box-shadow:var(--shadow-card)}
.office-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:14px}
.office-head h3{margin:0;font:700 18px/24px var(--font-d);color:var(--prussian)}
.office-head p{margin:4px 0 0;font-size:13px;color:var(--muted)}
#pokeCanvas{display:block;width:100%;max-width:1060px;height:auto;margin:0 auto;border-radius:14px;border:2px solid var(--prussian);image-rendering:pixelated;image-rendering:crisp-edges;background:#9fe4ef;cursor:pointer}
.poke-bar{margin-top:14px;padding:16px 20px;border-radius:20px;border:1px solid var(--periwinkle);background:var(--lavender);font-size:14px;line-height:1.5;color:var(--prussian);display:flex;flex-direction:column;gap:6px}
.poke-bar-top{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap}
.poke-bar b{font-family:var(--font-d);color:var(--persian);font-size:15px}
.poke-bar-foot{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;font-size:12.5px;color:var(--muted);margin-top:4px}
.office-cta{display:inline-flex;align-items:center;min-height:40px;padding:0 16px;border-radius:9999px;background:var(--persian);color:var(--white);font:600 13px var(--font-d);text-decoration:none}
.office-cta:hover{opacity:.92}
a{color:var(--persian);text-decoration:none;font-weight:600}a:hover{text-decoration:underline}
.idea{all:unset;cursor:pointer;color:var(--persian);font-weight:600}.idea:hover,.idea:focus-visible{text-decoration:underline}
.pub{display:flex;gap:6px;margin:0;align-items:center}
.pub input{width:190px;height:38px;padding:0 10px;font:400 12.5px var(--font-b);color:var(--prussian);background:var(--white);border:1px solid var(--periwinkle);border-radius:12px}
.pub button,.close{min-height:38px;padding:0 14px;cursor:pointer;font:600 12.5px var(--font-d);color:var(--white);background:var(--persian);border:0;border-radius:9999px}
.pub button:disabled{opacity:.6;cursor:wait}
dialog{width:min(740px,calc(100% - 28px));max-height:86vh;padding:28px;color:var(--prussian);background:var(--white);border:1px solid var(--periwinkle);border-radius:28px;box-shadow:var(--shadow-float)}
dialog::backdrop{background:rgba(11,37,69,.45)}
dialog h2{font:700 24px/1.2 var(--font-d);margin:0 0 12px;color:var(--prussian)}
dialog pre{white-space:pre-wrap;overflow-wrap:anywhere;font:400 14px/1.7 var(--font-b);color:var(--prussian);margin:0 0 20px;background:var(--lavender);padding:16px;border-radius:16px}
[hidden]{display:none!important}
.team{overflow-x:auto;padding:18px;background:var(--white);border:1px solid var(--periwinkle);border-radius:24px;box-shadow:var(--shadow-card)}
.map{position:relative;width:1380px;height:520px;margin:0 auto}
.map svg{position:absolute;inset:0}
.map path{fill:none;stroke:#94B3EE;stroke-width:1.75}
.map .zone{stroke:var(--persian);stroke-dasharray:6 6;opacity:.45}
.map marker path{fill:var(--persian);stroke:none}
.zl{position:absolute;left:16px;top:318px;padding:2px 10px;background:var(--white);font:600 12px/16px var(--font-d);color:var(--persian);border-radius:9999px}
.node{position:absolute;width:196px;height:112px;display:flex;flex-direction:column;align-items:flex-start;justify-content:space-between;gap:6px;padding:12px;cursor:pointer;text-align:left;color:var(--prussian);background:var(--white);border:1px solid var(--periwinkle);border-radius:18px;box-shadow:var(--shadow-card);transition:border-color .15s var(--ease),transform .1s var(--ease)}
.node:hover{border-color:var(--persian);transform:translateY(-1px)}
.node b{font:700 13px/18px var(--font-d);overflow-wrap:anywhere;color:var(--prussian)}.node small{font:600 11px/14px var(--font-d);color:var(--muted)}
.chips{display:flex;flex-wrap:wrap;gap:4px}
.chip{padding:2px 8px;border-radius:9999px;font:600 11px/14px var(--font-d);color:var(--persian);background:var(--lavender);border:1px solid var(--periwinkle)}
.chip.none{color:var(--muted);background:#F5F8FF;border-color:#D8E2FA}
#docchips{margin:0 0 14px}
.dash{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(420px,100%),1fr));gap:16px}
.dash .metrics{grid-column:1/-1;margin-bottom:4px}.dash .wide{grid-column:1/-1}
.card{min-width:0;padding:22px;border:1px solid var(--periwinkle);border-radius:24px;background:var(--white);box-shadow:var(--shadow-card)}
.card h3,.docm h3{margin:0 0 4px;font:700 16px/22px var(--font-d);color:var(--prussian)}
.card p,.docm p{margin:0 0 14px;color:var(--muted);font-size:13px}
.hbar{display:grid;grid-template-columns:minmax(130px,180px) 1fr 64px;align-items:center;gap:10px;margin:8px 0;font-size:12.5px;color:var(--muted)}
.hbar .lbl{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--prussian);font-weight:500}
.hbar .track{background:var(--lavender);border-radius:9999px;height:10px;overflow:hidden}
.hbar i{display:block;height:10px;border-radius:9999px;background:var(--persian)}
.hbar b{font-weight:700;color:var(--prussian);text-align:right;font-variant-numeric:tabular-nums}
.videos{display:flex;flex-wrap:wrap;gap:8px}
.vid{cursor:pointer;min-height:42px;padding:8px 14px;font:600 13px/18px var(--font-d);color:var(--prussian);background:var(--lavender);border:1px solid var(--periwinkle);border-radius:9999px}
.vid:hover{background:var(--persian);color:var(--white);border-color:var(--persian)}
.docm .metrics{grid-template-columns:repeat(auto-fit,minmax(130px,1fr));margin:0 0 12px}.docm .metric{padding:12px 14px;border-radius:16px}.docm .metric span{margin-bottom:4px}.docm .metric b{font-size:22px}
.docm h3{margin-top:18px}.docm a{display:inline-block;margin:14px 0}
.empty{padding:40px 24px;text-align:center;color:var(--muted)}
footer{padding:28px 0 40px;color:var(--muted);font:400 12.5px/18px var(--font-b);display:flex;justify-content:space-between;flex-wrap:wrap;gap:12px}
@media (max-width:760px){
 h1{font-size:28px}.hero-card{padding:22px 20px}.filters,.filters input{width:100%}.filters select{flex:1}
 .metrics{grid-template-columns:1fr 1fr}.metric{padding:16px}.metric b{font-size:28px}
 .hbar{grid-template-columns:minmax(100px,130px) 1fr 56px}
}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style></head><body>
<nav><div class="container">
 <span class="brand"><img src="/favicon.png" alt="Kuota">Kuota · Contenido</span>
 <div class="eco-nav" aria-label="Ecosistema Kuota">
  <a class="eco-link" href="https://kuota-studio.vercel.app/studio" target="_blank" rel="noopener noreferrer">Studio</a>
  <a class="eco-link active" href="/" aria-current="page">Contenido</a>
  <a class="eco-link" href="https://kuota-growth-office.vercel.app/" target="_blank" rel="noopener noreferrer">Office</a>
  <a class="eco-link" href="https://kuota-cx.vercel.app/" target="_blank" rel="noopener noreferrer">CX</a>
  <a class="eco-link" href="https://auditoria-archify.vercel.app/" target="_blank" rel="noopener noreferrer">Archify</a>
 </div>
 <span class="navr">
  <span class="status" id="dbBadge"><i></i><span id="dbBadgeTxt">En vivo desde Supabase</span></span>
  <form method="post" action="/"><button class="out" name="action" value="logout">Salir</button></form>
 </span>
</div></nav>
<main class="container">
<div id="degradedBanner" class="degraded-banner" role="alert" hidden></div>
<header>
 <div class="hero-card">
  <div>
   <p class="eyebrow">Registro global de Growth · Kuota</p>
   <h1>Cada tema, una sola vez</h1>
   <p class="lead">Ideas con investigación, calendario editorial, métricas de TikTok @kuota.pro, equipo de agentes y Feature Tracker oficial en una sola vista.</p>
  </div>
  <a class="hero-cta" href="https://kuota-growth-office.vercel.app/" target="_blank" rel="noopener noreferrer">Abrir Growth Office ↗</a>
 </div>
</header>
<div class="bar">
 <div class="tabs" role="tablist" aria-label="Secciones del panel">
  <button type="button" role="tab" data-t="metricas" aria-selected="true">Métricas</button>
  <button type="button" role="tab" data-t="idea" aria-selected="false">Ideas</button>
  <button type="button" role="tab" data-t="blog" aria-selected="false">Blog</button>
  <button type="button" role="tab" data-t="video" aria-selected="false">Redes</button>
  <button type="button" role="tab" data-t="equipo" aria-selected="false">Equipo</button>
  <button type="button" role="tab" data-t="oficina" aria-selected="false">Oficina</button>
  <button type="button" role="tab" data-t="features" aria-selected="false">Features</button>
 </div>
 <div class="filters">
  <input id="q" type="search" placeholder="Buscar tema" aria-label="Buscar tema">
  <select id="pilar" aria-label="Pilar"></select><select id="estado" aria-label="Estado"></select>
 </div>
</div>
<section class="metrics" id="kpis" aria-label="Resumen"></section>
<div class="frame" id="mainFrame"><div class="scroll"><table><thead id="head"></thead><tbody id="rows"></tbody></table></div></div>
<section class="team" id="team" aria-label="Equipo de agentes" hidden><div class="map" id="map"></div></section>
<section class="dash" id="dash" aria-label="Métricas de TikTok" hidden></section>
<section id="office" aria-label="Vista previa de Kuota Growth Office" hidden>
 <div class="office-wrap">
  <div class="office-head">
   <div>
    <h3>Kuota Growth HQ · Vista previa de oficina</h3>
    <p>Haz clic en cualquier estación para inspeccionar el agente, o abre la oficina interactiva completa en producción.</p>
   </div>
   <a class="office-cta" href="https://kuota-growth-office.vercel.app/" target="_blank" rel="noopener noreferrer">Abrir Oficina en vivo ↗</a>
  </div>
  <canvas id="pokeCanvas" width="800" height="448" role="img" aria-label="Vista previa de agentes de Kuota Growth HQ"></canvas>
  <div class="poke-bar">
   <div class="poke-bar-top"><b id="pokeName">CRM [EN VIVO · SUPABASE]</b><span id="pokeStats" class="dim" style="font-size:12.5px"></span></div>
   <div id="pokeMsg">Haz clic en cualquier estación para inspeccionar el rol del agente y su entregable en el CRM.</div>
   <div class="poke-bar-foot"><span>Sincronizado con el registro global de Kuota.</span><a href="https://kuota-growth-office.vercel.app/" target="_blank" rel="noopener noreferrer">Ir a kuota-growth-office.vercel.app ↗</a></div>
  </div>
 </div>
</section>
<section id="features" aria-label="Feature Tracker oficial de Kuota" hidden>
 <div class="ft-head">
  <div class="ft-meta">
   <span class="status"><i></i><span id="ftVer">Kuota v${FEATURES_TRACKER.version}</span></span>
   <span class="dim" id="ftUpdated">Fuente única en Git · features-tracker.json</span>
  </div>
  <div class="ft-actions">
   <div class="filters">
    <input id="ftQ" type="search" placeholder="Buscar feature o módulo" aria-label="Buscar feature">
    <select id="ftMod" aria-label="Módulo"></select>
    <select id="ftEst" aria-label="Estado"></select>
   </div>
   <button type="button" class="ft-btn" id="ftCopy">Copiar JSON (Sales CRM)</button>
   <button type="button" class="ft-btn" id="ftDl">Descargar JSON</button>
  </div>
 </div>
 <div class="pricing-grid" id="ftPricing" aria-label="Planes vigentes de Kuota"></div>
 <div class="metrics" id="ftKpis" aria-label="Resumen de features"></div>
 <div class="frame"><div class="scroll"><table><thead><tr><th>ID</th><th>Funcionalidad</th><th>Módulo</th><th>Release</th><th>Estado</th><th>Linear</th><th>Enlace</th></tr></thead><tbody id="ftRows"></tbody></table></div></div>
</section>
<dialog id="doc" aria-labelledby="doct"><h2 id="doct" tabindex="-1" autofocus></h2><div class="chips" id="docchips"></div><pre id="docb"></pre><div class="docm" id="docm"></div><form method="dialog"><button class="close">Cerrar</button></form></dialog>
<footer><span>Datos sincronizados en el servidor · Kuota v${FEATURES_TRACKER.version}</span><span><a href="https://kuota.pro/" target="_blank" rel="noopener noreferrer">kuota.pro</a> · <a href="https://kuota-studio.vercel.app/studio" target="_blank" rel="noopener noreferrer">Studio</a></span></footer>
</main>
<script>
const DATA = __DATA__;
const FOTOS = __FOTOS__, CUENTA = __CUENTA__;
const FEATURES_TRACKER = __FEATURES__;
const DB_STATUS = __DB_STATUS__;
const ORDER = {idea:["Idea","Reservada","Guion","Renderizado","Programado","Borrador","Publicado"], blog:["Pendiente","Investigado","Redactado","Subido"], video:["Pendiente","Guion","Renderizado","Programado","Borrador","Publicado"]};
const FUENTES = {noticia:"Noticia", consejo:"Consejo"};

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const cls = s => "s-" + String(s || "").toLowerCase().normalize("NFD").replace(/[^a-z]/g, "");
const validDate = v => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d; };
const fecha = d => { const dt = validDate(d); return dt ? dt.toLocaleDateString("es-PE", {day:"2-digit", month:"short", year:"numeric"}) : "—"; };
const fechaHoraLima = d => { const dt = validDate(d); return dt ? dt.toLocaleString("es-PE", {timeZone:"America/Lima", day:"2-digit", month:"short", hour:"2-digit", minute:"2-digit"}) : "—"; };
const horaSlot = v => {
  const dt = validDate(v && v.publicado);
  if (!dt) return "Sin hora";
  const h = Number(new Intl.DateTimeFormat("en-US", {timeZone:"America/Lima", hour:"2-digit", hour12:false}).format(dt)) % 24;
  return String(h).padStart(2,"0") + ":00";
};
const subida = v => {
  const dt = validDate(v && v.publicado);
  return dt ? dt.toLocaleString("es-PE", {timeZone:"America/Lima", day:"2-digit", month:"short", hour:"2-digit", minute:"2-digit"}) : "Sin fecha";
};
const dia = d => {
  if (!d) return "—";
  const base = String(d).slice(0, 10);
  const dt = validDate(base + "T12:00:00Z") || validDate(d);
  return dt ? dt.toLocaleDateString("es-PE", {day:"2-digit", month:"short"}) : "—";
};
const shortTitle = (s, max = 26) => {
  const clean = String(s || "").replace(/\\s+/g, " ").trim();
  return !clean ? "" : (clean.length > max ? clean.slice(0, max - 1) + "…" : clean);
};
const link = u => /^https:\\/\\/\\S+$/i.test(String(u || "").trim())
  ? '<a href="' + esc(String(u).trim()) + '" target="_blank" rel="noopener noreferrer">Ver ↗</a>'
  : '<span class="dim">—</span>';
const opts = (el, label, vals) => { el.innerHTML = '<option value="">' + esc(label) + '</option>' + vals.map(v => '<option>' + esc(v) + '</option>').join(""); };

if (DB_STATUS && !DB_STATUS.ok) {
  $("dbBadge").classList.add("warn");
  $("dbBadgeTxt").textContent = "Modo degradado";
  $("degradedBanner").textContent = "⚠ " + DB_STATUS.note + ". Las pestañas Features, Equipo y Oficina siguen operando con normalidad.";
  $("degradedBanner").hidden = false;
}

// Prioridad real de estado de idea usando el ranking completo de ORDER.video
const rankVideo = st => { const idx = ORDER.video.indexOf(st); return idx < 0 ? -1 : idx; };
const IDEAS = DATA.filter(x => FUENTES[x.tipo]).map(x => {
  const vs = DATA.filter(v => v.tipo === "video" && v.idea_id === x.id);
  const best = vs.slice().sort((a, b) => rankVideo(b.estado) - rankVideo(a.estado))[0];
  return {...x, estado: !best ? "Idea" : best.estado === "Pendiente" ? "Reservada" : best.estado, url: best && best.url, grupo: FUENTES[x.tipo]};
});
const list = () => tipo === "idea" ? IDEAS : DATA.filter(x => x.tipo === tipo && x.fuente !== "tiktok");
const group = x => tipo === "idea" ? x.grupo : x.pilar;
let tipo = "metricas";

// Diagrama de equipo (sincronizado con .claude/agents y .claude/skills + kuota-crm)
const TEAM = {
  "consultor-financiero": [0, 20, "Agente", [], "Redacta consejos financieros para dueños de mype y personas, y los sube al CRM como ideas.", "consejos-financieros/<fecha>.md"],
  "kuota-guionista": [230, 20, "Agente", ["kuota-guion-video"], "Escribe guiones Sci-Fi Sitcom Toon (Pepe, Carla, Rocki) desde consejos, noticias o blog.", "Videos_redes/Guiones/<tema>.md"],
  "kuota-video-producer": [460, 20, "Agente", ["lemo-opuscar"], "Renderiza video 9:16 TikTok + voces es-PE + música + mezcla -14 LUFS + portada 3:4 segura.", "Videos_redes/Renders/<tema>/*.mp4 + cover-tiktok.jpg"],
  "kuota-scheduler": [690, 20, "Agente", [], "Programa colas con intervalos en franjas pico (America/Lima) para testear horarios de mayor alcance.", "Videos_redes/schedule.json + hora_lima en CRM"],
  "kuota-tiktok-publisher": [920, 20, "Agente", [], "Sube el video con caption, hashtags, portada y etiqueta IA, y marca Publicado + hora exacta en el CRM.", "publish-receipt.json + estado Publicado en CRM"],
  "kuota-analista": [1150, 20, "Agente", [], "Lee métricas de TikTok, cruza vistas por hora Lima y retención 3 s, y recomienda qué probar.", "Pestaña Métricas del CRM y reporte en chat"],
  "kuota-news": [0, 170, "Skill", ["kuota-news"], "Busca noticias y normas del Perú (SUNAT, SBS, BCRP) que afectan a mypes y las sube como ideas.", "news/<fecha>.md"],
  "kuota-crm": [230, 170, "Agente", [], "Sincroniza el registro único de contenidos, URLs publicadas, horarios Lima y métricas entre Supabase y las oficinas.", "Supabase registro + kuota-contenido + office"],
  "kuota-tiktok-orquestador": [460, 170, "Agente", ["kuota-guion-video", "lemo-opuscar"], "Orquesta de punta a punta el flujo consejo → guion → render → portada → scheduler → publicación → CRM.", "Temporada completa lista y sincronizada"],
  "kuota-blog-orquestador": [920, 170, "Skill", ["kuota-blog-orquestador"], "Revisa cómo va el blog, encuentra lo que falta y lanza los agentes de esa línea cuando se lo pides.", "Reporte de estado y envío a la landing"],
  "kuota-blog": [0, 350, "Agente", [], "Propone temas de blog como preguntas directas de un dueño de mype.", "Blogcontent/Contenidos<fecha>.xlsx (Pendiente)"],
  "kuota-blog-research": [230, 350, "Agente", [], "Investiga cada pregunta con fuentes verificadas, sin redactar el artículo.", "Blogcontent/research/<tema>.md (Investigado)"],
  "kuota-blog-writer": [460, 350, "Agente", ["kuota-blog-redaccion"], "Redacta el artículo usando solo lo que trae la investigación.", "Blogcontent/articulos/<tema>.md (Redactado)"],
  "kuota-blog-images": [690, 350, "Agente", [], "Genera la imagen de cada artículo en Google Flow.", "Blogcontent/imágenes blog/<tema> (Con imagen)"],
  "kuota-blog-publisher": [920, 350, "Agente", [], "Sube los artículos listos a la web de Kuota, solo cuando se lo pides.", "Artículo publicado en el blog (Subido)"],
};
const LINKS = [["consultor-financiero", "kuota-guionista"], ["kuota-news", "kuota-guionista"], ["kuota-news", "kuota-blog"],
  ["kuota-guionista", "kuota-video-producer"], ["kuota-video-producer", "kuota-scheduler"], ["kuota-scheduler", "kuota-tiktok-publisher"],
  ["kuota-tiktok-publisher", "kuota-analista"], ["kuota-tiktok-orquestador", "kuota-video-producer"], ["kuota-crm", "kuota-tiktok-orquestador"],
  ["kuota-blog-writer", "kuota-guionista"], ["kuota-blog", "kuota-blog-research"], ["kuota-blog-research", "kuota-blog-writer"],
  ["kuota-blog-writer", "kuota-blog-images"], ["kuota-blog-images", "kuota-blog-publisher"]];
const chips = k => k[3].map(c => '<span class="chip">' + esc(c) + "</span>").join("") || '<span class="chip none">sin skill</span>';

function drawTeam() {
  const path = ([a, b]) => {
    const [x1, y1] = TEAM[a], [x2, y2] = TEAM[b];
    if (y1 === y2) return "M" + (x1 + 196) + " " + (y1 + 56) + "H" + (x2 - 4);
    if (x1 === x2) return "M" + (x1 + 98) + " " + (y1 < y2 ? y1 + 112 : y1) + "V" + (y1 < y2 ? y2 - 4 : y2 + 116);
    return "M" + (x1 + 196) + " " + (y1 + 56) + "C" + (x1 + 300) + " " + (y1 + 56) + " " + (x2 - 120) + " " + (y2 + 80) + " " + (x2 - 4) + " " + (y2 + 80);
  };
  $("map").innerHTML = '<svg width="1380" height="520" aria-hidden="true"><defs><marker id="tip" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L8 4L0 8z"/></marker></defs>' +
    '<rect class="zone" x="1" y="326" width="1140" height="160" rx="22" fill="none" stroke-dasharray="6 6"/>' +
    '<path class="zone" d="M1018 282V322" marker-end="url(#tip)"/>' +
    LINKS.map(l => '<path d="' + path(l) + '" marker-end="url(#tip)"/>').join("") + "</svg>" +
    '<span class="zl">Línea del blog · la coordina el orquestador</span>' +
    Object.entries(TEAM).map(([n, k]) => '<button type="button" class="node" data-n="' + esc(n) + '" style="left:' + k[0] + "px;top:" + k[1] + 'px">' +
      "<small>" + esc(k[2]) + "</small><b>" + esc(n) + '</b><span class="chips">' + chips(k) + "</span></button>").join("");
}
drawTeam();

$("map").onclick = ev => {
  const b = ev.target.closest(".node");
  if (!b) return;
  const n = b.dataset.n, k = TEAM[n];
  if (!k) return;
  const from = LINKS.filter(l => l[1] === n).map(l => l[0]), to = LINKS.filter(l => l[0] === n).map(l => l[1]);
  $("doct").textContent = n; $("docm").innerHTML = "";
  $("docchips").innerHTML = chips(k);
  $("docb").textContent = k[4] + "\\n\\nRecibe de: " + (from.join(", ") || "tu pedido") + "\\nEntrega a: " + (to.join(", ") || "—") + "\\nDeja: " + k[5];
  $("doc").showModal();
};

// ---- Métricas de TikTok
const seen = new Set();
const VIDEOS = FOTOS.filter(f => f && f.item_id && !seen.has(f.item_id) && seen.add(f.item_id)).sort((a, b) => String(b.publicado || "").localeCompare(String(a.publicado || "")));
const num = v => Number(v) || 0;
const sum = (xs, f) => xs.reduce((s, x) => s + num(f(x)), 0);
const pct = v => v == null ? "—" : (v * 100).toFixed(v < .1 ? 1 : 0) + "%";
const secs = v => v == null ? "—" : Math.round(v) + " s";
const acciones = v => num(v.likes) + num(v.comentarios) + num(v.compartidos) + num(v.guardados);
const tasa = v => num(v.vistas) ? acciones(v) / num(v.vistas) : null;
const media = (xs, f) => { const has = xs.filter(x => f(x) != null && num(x.vistas)); const t = sum(has, x => x.vistas); return t ? sum(has, x => f(x) * x.vistas) / t : null; };
const SEGUNDOS = ["1", "3", "5", "10", "15", "30", "60"];
const bars = (items, fmt, max) => {
  const top = max || Math.max(...items.map(i => num(i[1])), 0) || 1;
  return items.map(([l, v]) => '<div class="hbar" title="' + esc(l) + ": " + esc(fmt(v)) + '"><span class="lbl">' + esc(l) + '</span><span class="track"><i style="width:' +
    Math.min(100, num(v) / top * 100) + '%"></i></span><b>' + esc(fmt(v)) + "</b></div>").join("") || '<p class="dim">Sin datos todavía.</p>';
};
const card = (title, note, body, wide) => '<div class="card' + (wide ? " wide" : "") + '"><h3>' + esc(title) + "</h3><p>" + esc(note) + "</p>" + body + "</div>";
const tiles = k => '<div class="metrics">' + k.map(([l, v]) => '<div class="metric"><span>' + esc(l) + "</span><b>" + esc(v) + "</b></div>").join("") + "</div>";
const fuentes = vs => [...new Set(vs.flatMap(v => Object.keys(v.fuentes || {})))]
  .map(k => [k, media(vs, v => v.fuentes ? num(v.fuentes[k]) : null)]).sort((a, b) => b[1] - a[1]);
const videoLabel = v => { const t = shortTitle(v.titulo, 22); return t ? (subida(v) + " · " + t) : subida(v); };

function drawDash() {
  if (!VIDEOS.length) {
    $("dash").innerHTML = card("Sin métricas cargadas", "Pide al agente kuota-analista que actualice las métricas de TikTok @kuota.pro.", "", true);
    return;
  }
  const vistas = sum(VIDEOS, v => v.vistas), alcance = sum(CUENTA, d => d.alcance);
  const dias = CUENTA.slice(0, 14).reverse();
  const latestSnap = FOTOS[0]?.fecha ? dia(FOTOS[0].fecha) : "hoy";
  $("dash").innerHTML = tiles([["Vistas", vistas], ["Interacción", pct(vistas ? sum(VIDEOS, acciones) / vistas : null)],
      ["Siguen a los 3 s", pct(media(VIDEOS, v => v.retencion?.["3"]))], ["Tiempo promedio", secs(media(VIDEOS, v => v.tiempo_promedio))],
      ["Personas alcanzadas", alcance || "Sin dato"]]) +
    card("Vistas por día", "Toda la cuenta, últimos " + dias.length + " días. TikTok tarda 24 a 48 h en consolidar.", bars(dias.map(d => [dia(d.fecha), d.vistas]), num)) +
    card("Retención promedio", "Porcentaje que sigue viendo en cada segundo, ponderado por vistas.",
      bars(SEGUNDOS.map(s => [s + " s", media(VIDEOS, v => v.retencion?.[s])]).filter(x => x[1] != null), pct, 1)) +
    card("Vistas por video", "Fecha de subida Lima y título del episodio.", bars(VIDEOS.map(v => [videoLabel(v), v.vistas]), num)) +
    card("Interacción por video", "Likes, comentarios, compartidos y guardados entre vistas.", bars(VIDEOS.map(v => [videoLabel(v), tasa(v)]), pct)) +
    card("Rendimiento por hora de subida (Lima)", "Vistas promedio según la hora de publicación (America/Lima).",
      bars(Object.entries(VIDEOS.reduce((m, v) => { const h = horaSlot(v); (m[h] = m[h] || []).push(num(v.vistas)); return m; }, {}))
        .map(([h, vs]) => [h + " (" + vs.length + ")", Math.round(vs.reduce((a, b) => a + b, 0) / vs.length)]).sort((a, b) => b[1] - a[1]), num)) +
    card("De dónde llegan las vistas", "Reparto por fuente de tráfico.", bars(fuentes(VIDEOS), pct, 1)) +
    card("Detalle por video", "Último corte: " + latestSnap + " · selecciona un video para ver histórico y retención.",
      '<div class="videos">' + VIDEOS.map(v => '<button type="button" class="vid" data-id="' + esc(v.item_id) + '">' + esc(videoLabel(v)) + "</button>").join("") + "</div>", true);
}

$("dash").onclick = ev => {
  const b = ev.target.closest(".vid");
  if (!b) return;
  const v = VIDEOS.find(x => String(x.item_id) === String(b.dataset.id));
  if (!v) return;
  const hist = FOTOS.filter(f => String(f.item_id) === String(v.item_id)).reverse();
  $("doct").textContent = "Subido el " + subida(v);
  $("docchips").innerHTML = ""; $("docb").textContent = v.titulo || "Sin descripción";
  $("docm").innerHTML = tiles([["Vistas", num(v.vistas)], ["Likes", num(v.likes)], ["Comentarios", num(v.comentarios)], ["Compartidos", num(v.compartidos)],
      ["Guardados", num(v.guardados)], ["Interacción", pct(tasa(v))], ["Tiempo promedio", secs(v.tiempo_promedio)], ["Lo ven completo", pct(v.ve_completo)]]) +
    "<h3>Retención</h3><p>Duración: " + esc(secs(v.duracion)) + "</p>" + bars(SEGUNDOS.filter(s => v.retencion?.[s] != null).map(s => [s + " s", v.retencion[s]]), pct, 1) +
    "<h3>Fuentes de tráfico</h3>" + bars(fuentes([v]), pct, 1) +
    "<h3>Histórico de vistas</h3><p>Una barra por cada día en que se guardó una foto.</p>" + bars(hist.map(f => [dia(f.fecha), f.vistas]), num) +
    '<a href="https://www.tiktok.com/@kuota.pro/video/' + encodeURIComponent(String(v.item_id)) + '" target="_blank" rel="noopener noreferrer">Ver en TikTok ↗</a>';
  $("doc").showModal();
};
drawDash();

// ---- Vista previa ligera de Kuota Growth HQ (cachea contadores y reloj Lima sin quemar CPU a 60fps)
const POKE_AGENTS = [
  { id: "kuota-tiktok-orquestador", label: "ORQUESTADOR", dx: 168, dy: 50, w: 64, col: "#f2541b", hair: "#f2541b", isRocki: true },
  { id: "kuota-guionista", label: "GUIONISTA", dx: 42, dy: 88, w: 52, col: "#e03e45", hair: "#2a1b14" },
  { id: "kuota-video-producer", label: "PRODUCER", dx: 104, dy: 98, w: 52, col: "#f5b82e", hair: "#1d2436" },
  { id: "kuota-tiktok-publisher", label: "PUBLICADOR", dx: 172, dy: 108, w: 56, col: "#1A3BB0", hair: "#4a2b18" },
  { id: "kuota-crm", label: "CRM", dx: 240, dy: 104, w: 52, col: "#2b9c74", hair: "#52341c", alert: "! CRM vivo" },
  { id: "kuota-news", label: "NEWS", dx: 302, dy: 114, w: 52, col: "#7c3aed", hair: "#f0b841" },
  { id: "consultor-financiero", label: "FINANZAS", dx: 64, dy: 158, w: 52, col: "#1f9a52", hair: "#2c3e50" },
  { id: "kuota-analista", label: "ANALISTA", dx: 134, dy: 166, w: 52, col: "#0ea5e9", hair: "#1e293b" },
  { id: "kuota-scheduler", label: "SCHEDULER", dx: 204, dy: 174, w: 52, col: "#ec4899", hair: "#d62839" },
  { id: "kuota-blog-writer", label: "BLOG", dx: 274, dy: 178, w: 52, col: "#14b8a6", hair: "#78350f" },
];
const PUB_CNT = DATA.filter(x => x.tipo === "video" && x.estado === "Publicado").length;
const VID_CNT = DATA.filter(x => x.tipo === "video").length;
let pokeTick = 0, pokeTimer = null, pokeSel = "kuota-crm", cachedClock = "", lastClockMs = 0;
const pokeBuf = document.createElement("canvas"); pokeBuf.width = 400; pokeBuf.height = 224;
const pctx = pokeBuf.getContext("2d"); pctx.imageSmoothingEnabled = false;

function drawPokeOffice() {
  const cv = $("pokeCanvas"); if (!cv || $("office").hidden) return;
  const ctx = cv.getContext("2d"); pokeTick++;
  const W = 400, T = 16;
  $("pokeStats").textContent = PUB_CNT + "/" + VID_CNT + " videos publicados · " + IDEAS.length + " ideas";
  const now = Date.now();
  if (!cachedClock || now - lastClockMs > 15000) {
    cachedClock = new Date(now).toLocaleTimeString("es-PE", { timeZone: "America/Lima", hour: "2-digit", minute: "2-digit", hour12: false });
    lastClockMs = now;
  }
  for (let r = 2; r < 14; r++) for (let c = 0; c < 25; c++) {
    const x = c * T, y = r * T;
    pctx.fillStyle = ((r + c) % 2 === 0) ? "#9fe4ef" : "#95dce8"; pctx.fillRect(x, y, T, T);
    pctx.fillStyle = "#b4edf5"; pctx.fillRect(x + 1, y + 1, T - 2, 1);
    pctx.fillStyle = "#6ec2d3"; pctx.fillRect(x, y + T - 1, T, 1); pctx.fillRect(x + T - 1, y, 1, T);
  }
  pctx.fillStyle = "rgba(20,48,72,.16)"; pctx.fillRect(0, 32, W, 4);
  pctx.fillStyle = "#f2da74"; pctx.fillRect(0, 0, W, 27);
  pctx.fillStyle = "#e5c858"; for (let x = 0; x < W; x += 16) pctx.fillRect(x, 0, 1, 27);
  pctx.fillStyle = "#1b1422"; pctx.fillRect(0, 26, W, 1);
  pctx.fillStyle = "#693780"; pctx.fillRect(0, 27, W, 2);
  pctx.fillStyle = "#482359"; pctx.fillRect(0, 29, W, 3);
  pctx.fillStyle = "#1b1422"; pctx.fillRect(0, 31, W, 1);
  pctx.fillStyle = "#1b1422"; pctx.fillRect(148, 2, 104, 21);
  pctx.fillStyle = "#5c3822"; pctx.fillRect(149, 3, 102, 19);
  pctx.fillStyle = "#14261c"; pctx.fillRect(151, 5, 98, 15);
  pctx.fillStyle = "#9ef0a8"; pctx.font = "bold 8px monospace"; pctx.textAlign = "center";
  pctx.fillText("KUOTA GROWTH HQ", 200, 15);
  pctx.fillStyle = "#1b1422"; pctx.fillRect(266, 5, 26, 18); pctx.fillRect(267, 3, 24, 22);
  pctx.fillStyle = "#ffffff"; pctx.fillRect(268, 7, 22, 14); pctx.fillRect(269, 6, 20, 16);
  pctx.fillStyle = "#1b1422"; pctx.font = "bold 7px monospace"; pctx.fillText(cachedClock, 279, 16);
  pctx.fillStyle = "#8c1d24"; pctx.fillRect(164, 80, 72, 19);
  pctx.fillStyle = "#e03e45"; pctx.fillRect(165, 81, 70, 15);
  POKE_AGENTS.forEach((a, i) => {
    const bob = (pokeTick + i) % 4 === 0 ? -1 : 0;
    const ax = a.dx + 19, ay = a.dy + 5;
    pctx.fillStyle = "#1b1422"; pctx.fillRect(ax - 6, ay - 16 + bob, 12, 14);
    pctx.fillStyle = a.hair; pctx.fillRect(ax - 5, ay - 15 + bob, 10, 5);
    pctx.fillStyle = a.isRocki ? "#ffffff" : "#f4c599"; pctx.fillRect(ax - 5, ay - 10 + bob, 10, 5);
    pctx.fillStyle = "#1b1422"; pctx.fillRect(ax - 3, ay - 9 + bob, 2, 2); pctx.fillRect(ax + 1, ay - 9 + bob, 2, 2);
    pctx.fillStyle = a.col; pctx.fillRect(ax - 5, ay - 5 + bob, 10, 6);
    pctx.fillStyle = pokeSel === a.id ? "#ffe066" : "#1b1422"; pctx.fillRect(a.dx - (pokeSel === a.id ? 1 : 0), a.dy - (pokeSel === a.id ? 1 : 0), a.w + (pokeSel === a.id ? 2 : 0), 22 + (pokeSel === a.id ? 2 : 0));
    pctx.fillStyle = "#1b1422"; pctx.fillRect(a.dx, a.dy, a.w, 22);
    pctx.fillStyle = "#e8c07a"; pctx.fillRect(a.dx + 1, a.dy + 1, a.w - 2, 9);
    pctx.fillStyle = "#a05a2c"; pctx.fillRect(a.dx + 1, a.dy + 11, a.w - 2, 10);
    pctx.fillStyle = "#753d1a"; pctx.fillRect(a.dx + 3, a.dy + 12, a.w - 6, 8);
    pctx.fillStyle = "#ffe9b8"; pctx.font = "bold 6px monospace"; pctx.textAlign = "center";
    pctx.fillText(a.label, a.dx + a.w / 2, a.dy + 18);
    const mx = a.dx + a.w - 18, my = a.dy - 8;
    pctx.fillStyle = "#1b1422"; pctx.fillRect(mx, my, 16, 14);
    pctx.fillStyle = "#d4dce6"; pctx.fillRect(mx + 1, my + 1, 14, 11);
    pctx.fillStyle = (pokeTick + i) % 2 === 0 ? "#2de2e6" : "#384152"; pctx.fillRect(mx + 3, my + 3, 10, 7);
    if (a.alert) {
      const bw = 54, bx = ax - bw / 2, by = ay - 30 + bob;
      pctx.fillStyle = "#d99b1e"; pctx.fillRect(bx, by, bw, 12);
      pctx.fillStyle = "#fffdf5"; pctx.fillRect(bx + 1, by + 1, bw - 2, 10);
      pctx.fillStyle = "#1b1422"; pctx.font = "bold 6px monospace"; pctx.fillText(a.alert, ax, by + 8);
    }
  });
  pctx.textAlign = "left";
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.drawImage(pokeBuf, 0, 0, cv.width, cv.height);
}
$("pokeCanvas").onclick = ev => {
  const cv = $("pokeCanvas"), r = cv.getBoundingClientRect();
  const mx = (ev.clientX - r.left) * (400 / r.width), my = (ev.clientY - r.top) * (224 / r.height);
  const hit = POKE_AGENTS.find(a => mx >= a.dx - 4 && mx <= a.dx + a.w + 4 && my >= a.dy - 20 && my <= a.dy + 24);
  if (!hit) return;
  pokeSel = hit.id;
  drawPokeOffice();
  const k = TEAM[hit.id];
  $("pokeName").textContent = hit.label + " [CRM EN VIVO · " + hit.id + "]";
  $("pokeMsg").textContent = k ? k[4] + " · Entrega: " + k[5] : "Agente CRM de Kuota sincronizado con Supabase.";
};

function drawFeatures() {
  const ft = FEATURES_TRACKER || { version: "5.23.0", app_version_code: 49, features: [], pricing: { plans: [] } };
  const all = Array.isArray(ft.features) ? ft.features : [];
  $("ftVer").textContent = "Kuota v" + (ft.version || "5.23.0") + " · build " + (ft.app_version_code || 49);
  $("ftUpdated").textContent = "Fuente única en Git (features-tracker.json) · " + (ft.updated_at ? fecha(ft.updated_at) : "hoy");

  const plans = Array.isArray(ft.pricing?.plans) ? ft.pricing.plans : [];
  const promo = ft.pricing?.early_adopter_promo;
  $("ftPricing").innerHTML = plans.map(p => {
    const isBasic = p.id === "BASIC";
    const priceTxt = p.monthly_price_pen === 0 ? "S/ 0 / mes" : ("S/ " + p.monthly_price_pen + " + IGV / mes");
    const limitTxt = p.max_daily_sales ? ("Hasta " + p.max_daily_sales + " ventas/día · " + p.max_users + " usuario")
      : p.max_tx_pen ? ("Hasta S/ " + p.max_tx_pen + "/tx · " + p.max_users + " usuarios")
      : ("Sin tope por venta · " + p.max_users + " usuarios · Multi-POS");
    const promoBadge = isBasic && promo?.active ? '<span class="pill" style="background:#FFFEFF;color:#1A3BB0;border-color:#FFFEFF;align-self:flex-start">Promo: ' + esc(promo.label) + ' (S/ 0)</span>' : "";
    return '<div class="plan-card' + (isBasic ? " featured" : "") + '">' + promoBadge +
      '<h3>' + esc(p.name) + '</h3><div class="plan-price">' + esc(priceTxt) + '</div>' +
      '<div class="plan-meta">' + esc(limitTxt) + '<br>Tarjeta: ' + esc(p.card_fee || "1 % + IGV") + ' · Yape/Plin: ' + esc(p.yape_plin_fee || "0 %") + '</div></div>';
  }).join("");

  const mods = [...new Set(all.map(x => x.module).filter(Boolean))].sort();
  const ests = ["Producción", "En progreso", "Planificado"].filter(s => all.some(x => x.status === s));
  if (!$("ftMod").options.length) opts($("ftMod"), "Todos los módulos", mods);
  if (!$("ftEst").options.length) opts($("ftEst"), "Todos los estados", ests);
  const k = [
    ["Total features", all.length],
    ["Producción", all.filter(x => x.status === "Producción").length],
    ["En progreso", all.filter(x => x.status === "En progreso").length],
    ["Planificado", all.filter(x => x.status === "Planificado").length],
  ];
  $("ftKpis").innerHTML = k.map(([l, n]) => '<div class="metric"><span>' + esc(l) + '</span><b>' + n + '</b></div>').join("");
  const q = $("ftQ").value.toLowerCase(), m = $("ftMod").value, s = $("ftEst").value;
  const xs = all.filter(x => (!m || x.module === m) && (!s || x.status === s) &&
    (!q || (x.id + " " + x.title + " " + x.summary + " " + x.module + " " + (x.linear_id || "")).toLowerCase().includes(q)));
  $("ftRows").innerHTML = xs.map(x => '<tr><td class="ft-code">' + esc(x.id) + '</td><td class="t">' + esc(x.title) +
    '<span class="ft-sub">' + esc(x.summary || "") + '</span></td><td class="dim">' + esc(x.module) +
    '</td><td class="ft-code">' + esc(x.release || "—") + '</td><td><span class="pill ' + cls(x.status) + '"><i></i>' + esc(x.status) +
    '</span></td><td>' + (x.linear_id ? '<a class="ft-code" href="https://linear.app/juzaki/issue/' + encodeURIComponent(String(x.linear_id)) + '" target="_blank" rel="noopener noreferrer">' + esc(x.linear_id) + '</a>' : '<span class="dim">—</span>') +
    '</td><td>' + link(x.url) + '</td></tr>').join("") || '<tr><td colspan="7" class="empty">Sin features con ese filtro</td></tr>';
}
["ftQ", "ftMod", "ftEst"].forEach(id => $(id).oninput = drawFeatures);
$("ftCopy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(JSON.stringify(FEATURES_TRACKER, null, 2));
    $("ftCopy").textContent = "JSON copiado ✓";
    setTimeout(() => { $("ftCopy").textContent = "Copiar JSON (Sales CRM)"; }, 2200);
  } catch { window.open("/?features=1", "_blank", "noopener,noreferrer"); }
};
$("ftDl").onclick = () => {
  const blob = new Blob([JSON.stringify(FEATURES_TRACKER, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "features-tracker.json"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
};

function setup() {
  const team = tipo === "equipo", dash = tipo === "metricas", off = tipo === "oficina", feat = tipo === "features";
  $("team").hidden = !team;
  $("dash").hidden = !dash;
  $("office").hidden = !off;
  $("features").hidden = !feat;
  if (pokeTimer) { clearInterval(pokeTimer); pokeTimer = null; }
  if (off) { drawPokeOffice(); pokeTimer = setInterval(drawPokeOffice, 700); }
  if (feat) drawFeatures();
  [document.querySelector(".filters"), $("kpis"), $("mainFrame")].forEach(el => { if (el) el.hidden = team || dash || off || feat; });
  if (team || dash || off || feat) return;
  const xs = list();
  const estados = [...new Set([...ORDER[tipo], ...xs.map(x => x.estado)])].filter(e => xs.some(x => x.estado === e));
  opts($("pilar"), tipo === "idea" ? "Todas las fuentes" : "Todos los pilares", [...new Set(xs.map(group).filter(Boolean))].sort());
  opts($("estado"), "Todos los estados", estados);
  $("pilar").hidden = tipo === "video";
  const k = [["Total", xs.length], ...estados.map(e => [e, xs.filter(x => x.estado === e).length])];
  if (tipo === "blog") k.push(["Con imagen", xs.filter(x => x.con_imagen).length]);
  $("kpis").innerHTML = k.map(([l, n]) => '<div class="metric"><span>' + esc(l) + '</span><b>' + n + '</b></div>').join("");
  $("head").innerHTML = tipo === "idea" ? "<tr><th>Idea</th><th>Fuente</th><th>Categoría</th><th>Estado</th><th>Actualizado</th><th>Video</th></tr>" : "<tr><th>Tema</th>" + (tipo === "blog" ? "<th>Pilar</th>" : "") + "<th>Estado</th>" +
    (tipo === "blog" ? "<th>Imagen</th>" : "") + "<th>Responsable</th><th>" + (tipo === "video" ? "Hora Lima" : "Actualizado") + "</th><th>Enlace</th></tr>";
  render();
}

function render() {
  const q = $("q").value.toLowerCase(), p = $("pilar").value, e = $("estado").value;
  const xs = list().filter(x => (!p || group(x) === p) && (!e || x.estado === e) &&
    (!q || (String(x.titulo || "") + " " + String(x.fuente || "")).toLowerCase().includes(q)));
  const pill = x => '<td><span class="pill ' + cls(x.estado) + '"><i></i>' + esc(x.estado) + "</span></td>";
  const date = x => '<td class="dim">' + esc(tipo === "video" ? fechaHoraLima(x.publicado_at || x.programado_para || x.updated_at) : fecha(x.updated_at)) + "</td>";
  const publish = x => '<form class="pub" method="post" action="/"><input type="hidden" name="action" value="publicar">' +
    '<input type="hidden" name="id" value="' + esc(x.id) + '"><input type="url" name="url" required pattern="https://.+" placeholder="https://tiktok.com/..." aria-label="Enlace del video publicado">' +
    '<button type="submit">Publicar</button></form>';
  $("rows").innerHTML = xs.map(x => tipo === "idea"
    ? '<tr><td class="t"><button type="button" class="idea" data-id="' + esc(x.id) + '">' + esc(x.titulo) + '</button></td><td class="dim">' + esc(x.grupo) +
      '</td><td class="dim">' + esc(x.pilar || "—") + "</td>" + pill(x) + date(x) + "<td>" + link(x.url) + "</td></tr>"
    : '<tr><td class="t">' + esc(x.titulo) + "</td>" +
      (tipo === "blog" ? '<td class="dim">' + esc(x.pilar || "—") + "</td>" : "") + pill(x) +
      (tipo === "blog" ? "<td>" + (x.con_imagen ? "Sí" : '<span class="dim">—</span>') + "</td>" : "") +
      '<td class="dim">' + esc(x.responsable || "—") + "</td>" + date(x) + "<td>" +
      (tipo === "video" && x.estado !== "Publicado" ? publish(x) : link(x.url)) + "</td></tr>"
  ).join("") || '<tr><td colspan="7" class="empty">Sin resultados con ese filtro</td></tr>';
}

$("rows").addEventListener("submit", ev => {
  const btn = ev.target.querySelector("button[type=submit]");
  if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
});

$("rows").onclick = async ev => {
  const b = ev.target.closest(".idea");
  if (!b) return;
  $("doct").textContent = b.textContent; $("docchips").innerHTML = ""; $("docm").innerHTML = ""; $("docb").textContent = "Cargando investigación…"; $("doc").showModal();
  const r = await fetch("/?detalle=" + encodeURIComponent(b.dataset.id)).catch(() => null);
  if ($("doct").textContent === b.textContent) $("docb").textContent = r && r.ok ? await r.text() : "No se pudo cargar. Recarga la página.";
};

// Cerrar <dialog> haciendo clic en el backdrop
$("doc").addEventListener("click", ev => {
  if (ev.target === $("doc")) $("doc").close();
});

const tabBtns = [...document.querySelectorAll("[role=tab]")];
tabBtns.forEach((b, idx) => {
  b.onclick = () => {
    tabBtns.forEach(o => o.setAttribute("aria-selected", String(o === b)));
    tipo = b.dataset.t; history.replaceState(null, "", "#" + tipo); $("q").value = ""; setup();
  };
  b.onkeydown = ev => {
    if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
      ev.preventDefault();
      const next = tabBtns[(idx + (ev.key === "ArrowRight" ? 1 : -1) + tabBtns.length) % tabBtns.length];
      next.focus(); next.click();
    }
  };
});

["q", "pilar", "estado"].forEach(id => $(id).oninput = render);
const ALLOWED_TABS = new Set(["metricas", "idea", "blog", "video", "equipo", "oficina", "features"]);
const hashTab = location.hash.slice(1);
const tab = ALLOWED_TABS.has(hashTab) ? document.querySelector('[data-t="' + hashTab + '"]') : null;
if (tab) tab.click(); else setup();
</script></body></html>`;
