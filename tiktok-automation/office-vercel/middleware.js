// Vercel Routing Middleware — Protección server-side con cookie HttpOnly firmada HMAC-SHA256 para Kuota Growth Office.
// Bloquea acceso público al CRM interno y a POST /api/action; mantiene abiertos /api/health y favicons.
import { next } from '@vercel/functions';

export const config = {
  matcher: [
    '/((?!api/health$|favicon\\.png$|favicon\\.ico$).*)',
  ],
};

const COOKIE_NAME = 'kuota_office';
const SESSION_DAYS = 30;
const SESSION_MAX_AGE = SESSION_DAYS * 86400;

function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

async function signExp(expStr, secret) {
  const enc = new TextEncoder();
  const keyMat = await crypto.subtle.digest('SHA-256', enc.encode('kuota-office-session-v1:' + secret));
  const key = await crypto.subtle.importKey(
    'raw',
    keyMat,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode('kuota-office:' + expStr));
  let bin = '';
  const bytes = new Uint8Array(sig);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hasValidSession(request, secret) {
  const rawCookies = request.headers.get('cookie') || '';
  const entry = rawCookies.split(/;\s*/).find((c) => c.startsWith(`${COOKIE_NAME}=`));
  if (!entry) return false;
  const token = entry.slice(COOKIE_NAME.length + 1);
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const expStr = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now() || !sig) return false;
  const expected = await signExp(expStr, secret);
  return timingSafeEqualStr(sig, expected);
}

function buildCookie(value, maxAge) {
  return `${COOKIE_NAME}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function safeNextPath(raw) {
  const s = String(raw || '/').trim();
  if (!/^\/(?:[^/\\]|$)/.test(s) || s.includes('\\') || s.startsWith('/__office_auth')) return '/';
  try {
    const u = new URL(s, 'https://kuota.local');
    if (u.origin !== 'https://kuota.local') return '/';
    return u.pathname + u.search;
  } catch {
    return '/';
  }
}

const GATE_SEC_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'X-Robots-Tag': 'noindex, nofollow',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function escAttr(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function renderGate(nextPath, errorMessage = '') {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Acceso interno · Kuota Growth Office</title>
  <meta name="robots" content="noindex, nofollow">
  <link rel="icon" type="image/png" href="/favicon.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Plus+Jakarta+Sans:wght@600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --white:#FFFEFF; --lavender:#E6EDFD; --periwinkle:#AFC5F6;
      --persian:#1A3BB0; --prussian:#0B2545; --muted:#4A5F7E; --danger:#B91C1C;
    }
    * { box-sizing:border-box; margin:0; padding:0; }
    body {
      min-height:100vh; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:24px;
      background:var(--lavender); color:var(--prussian);
      font-family:"Inter",system-ui,-apple-system,sans-serif; -webkit-font-smoothing:antialiased;
    }
    .card {
      width:100%; max-width:420px; background:var(--white); border:1px solid var(--periwinkle);
      border-radius:24px; padding:32px 28px 26px; box-shadow:0 2px 8px rgba(11,37,69,.06);
    }
    .brand { display:flex; align-items:center; gap:12px; margin-bottom:20px; }
    .brand img { width:40px; height:40px; border-radius:12px; object-fit:contain; }
    .brand-title { font-family:"Plus Jakarta Sans",system-ui,sans-serif; font-weight:700; font-size:17px; color:var(--prussian); }
    .brand-sub { font-size:12px; color:var(--muted); }
    .badge {
      display:inline-flex; align-items:center; gap:6px; font-family:"Plus Jakarta Sans",system-ui,sans-serif;
      font-size:12px; font-weight:600; color:var(--persian); background:var(--lavender);
      border:1px solid var(--periwinkle); padding:5px 12px; border-radius:9999px; margin-bottom:12px;
    }
    h1 {
      font-family:"Plus Jakarta Sans",system-ui,sans-serif; font-size:28px; font-weight:700;
      line-height:1.2; letter-spacing:-0.01em; margin-bottom:8px; color:var(--prussian);
    }
    p.lead { font-size:14px; line-height:1.5; color:var(--muted); margin-bottom:22px; }
    label { display:block; font-family:"Plus Jakarta Sans",system-ui,sans-serif; font-size:13px; font-weight:600; color:var(--prussian); margin-bottom:8px; }
    input[type="password"] {
      width:100%; height:52px; padding:0 16px; border-radius:16px; border:1px solid var(--periwinkle);
      background:var(--white); color:var(--prussian); font-size:16px; font-family:"Inter",sans-serif;
    }
    input[type="password"]:focus { outline:none; border:2px solid var(--persian); padding:0 15px; }
    button {
      margin-top:18px; width:100%; height:56px; border:0; border-radius:9999px; cursor:pointer;
      background:var(--persian); color:var(--white);
      font-family:"Plus Jakarta Sans",system-ui,sans-serif; font-size:16px; font-weight:600;
      transition:opacity .15s ease;
    }
    button:hover { opacity:.92; }
    button:focus-visible { outline:3px solid var(--periwinkle); outline-offset:2px; }
    .err {
      margin-top:12px; padding:11px 14px; border-radius:14px; background:#FEF2F2;
      border:1px solid #FCA5A5; color:var(--danger); font-size:13px; font-weight:500;
      display:flex; align-items:flex-start; gap:8px; line-height:1.4;
    }
    .foot {
      margin-top:20px; padding-top:14px; border-top:1px solid var(--lavender);
      font-size:12px; color:var(--muted); text-align:center;
      display:flex; flex-direction:column; gap:8px;
    }
    .links { display:flex; justify-content:center; flex-wrap:wrap; gap:12px; }
    .links a { color:var(--persian); text-decoration:none; font-weight:600; font-size:12px; }
    .links a:hover { text-decoration:underline; }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <img src="/favicon.png" alt="Kuota">
      <div>
        <div class="brand-title">Kuota</div>
        <div class="brand-sub">Growth Office · CRM y Agentes</div>
      </div>
    </div>
    <span class="badge">Acceso interno</span>
    <h1>Oficina de Growth</h1>
    <p class="lead">Ingresa la contraseña del equipo de Kuota para abrir la oficina de agentes y gestionar el CRM de contenidos.</p>
    <form method="post" action="/__office_auth">
      <input type="hidden" name="next" value="${escAttr(nextPath)}">
      <label for="password">Contraseña del equipo</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
      ${errorMessage ? `<p class="err" role="alert"><span aria-hidden="true">⚠</span><span>${escAttr(errorMessage)}</span></p>` : ''}
      <button type="submit">Entrar a Kuota Office</button>
    </form>
    <div class="foot">
      <span>Sesión firmada con HMAC-SHA256 &middot; Cookie HttpOnly (30 días)</span>
      <nav class="links" aria-label="Ecosistema Kuota">
        <a href="https://kuota-contenido.vercel.app/" target="_blank" rel="noopener noreferrer">Contenido</a>
        <a href="https://kuota-studio.vercel.app/studio" target="_blank" rel="noopener noreferrer">Studio</a>
        <a href="https://kuota.pro/" target="_blank" rel="noopener noreferrer">kuota.pro</a>
      </nav>
    </div>
  </main>
</body>
</html>`;
}

export default async function middleware(request) {
  const PASS = (process.env.OFFICE_PASSWORD || process.env.DASHBOARD_PASSWORD || '').trim();
  const SECRET = (process.env.OFFICE_SECRET || PASS).trim();
  if (!PASS) {
    return new Response('Falta configurar DASHBOARD_PASSWORD u OFFICE_PASSWORD en Vercel.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const url = new URL(request.url);

  if (url.pathname === '/__office_auth') {
    if (request.method !== 'POST') {
      return new Response(null, { status: 303, headers: { Location: '/', 'Cache-Control': 'no-store' } });
    }
    const params = new URLSearchParams(await request.text());
    if ((params.get('action') || '') === 'logout') {
      return new Response(null, {
        status: 303,
        headers: {
          'Set-Cookie': buildCookie('', 0),
          Location: '/',
          'Cache-Control': 'no-store',
        },
      });
    }
    const submitted = (params.get('password') || '').trim();
    const target = safeNextPath(params.get('next'));
    if (!timingSafeEqualStr(submitted, PASS)) {
      return new Response(
        renderGate(target, 'Contraseña incorrecta. Usa la clave del equipo de Kuota Growth.'),
        {
          status: 401,
          headers: GATE_SEC_HEADERS,
        },
      );
    }
    const expStr = String(Date.now() + SESSION_MAX_AGE * 1000);
    const sig = await signExp(expStr, SECRET);
    return new Response(null, {
      status: 303,
      headers: {
        'Set-Cookie': buildCookie(`${expStr}.${sig}`, SESSION_MAX_AGE),
        Location: target,
        'Cache-Control': 'no-store',
      },
    });
  }

  if (await hasValidSession(request, SECRET)) {
    return next({
      headers: {
        'Cache-Control': 'private, no-store',
      },
    });
  }

  const accept = request.headers.get('accept') || '';
  if (url.pathname.startsWith('/api/') || (accept.includes('application/json') && !accept.includes('text/html'))) {
    return new Response(
      JSON.stringify({ error: 'Acceso restringido. Inicia sesión en Kuota Growth Office.' }),
      {
        status: 401,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      },
    );
  }

  const nextPath = safeNextPath(url.pathname + url.search);
  return new Response(renderGate(nextPath), {
    status: 401,
    headers: GATE_SEC_HEADERS,
  });
}
