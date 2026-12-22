// Pantalla pública "Caja en Vivo" para cajeros (/caja/:token + /api/v1/public/cashier/:token/feed) — Kuota v3.8.
// Diseñada para el celular del cajero: sin login del dueño, sin totales diarios ni saldos;
// incluye verificador instantáneo de código de 3 dígitos y voz parlante en español (es-PE).
import { Router } from 'express';
import { fail } from '../security/http.js';
import { rateLimit } from '../security/guards.js';
import { getCashierLiveFeed, resolveCashierToken } from '../services/cashierLink.service.js';
import {
  acquireSseSlot,
  jitteredSseTiming,
  onStreamShutdown,
  subscribeCashierRevoked,
  subscribeMerchantPayments
} from '../services/paymentEventsBus.js';
import { sendJsonWithEtag } from '../security/edgeCache.js';

export const cashierPublicApiRouter = Router();
export const cashierPageRouter = Router();

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

cashierPublicApiRouter.get(
  '/:token/feed',
  rateLimit({ name: 'cashier-feed', windowMs: 60_000, max: 120 }),
  async (req, res) => {
    const feed = await getCashierLiveFeed(String(req.params.token || ''));
    if (!feed) {
      return fail(res, 404, 'CASHIER_LINK_REVOKED', 'Este enlace de Caja en Vivo fue revocado o ya no es válido.');
    }
    sendJsonWithEtag(req, res, feed, { isPrivate: true });
  }
);

// Kuota v3.9 / v5.23 · Stream SSE en tiempo real con tope por instancia y jitter anti-tormenta
cashierPublicApiRouter.get(
  '/:token/stream',
  rateLimit({ name: 'cashier-stream', windowMs: 60_000, max: 30 }),
  async (req, res) => {
    const ctx = await resolveCashierToken(String(req.params.token || ''));
    if (!ctx) {
      return fail(res, 404, 'CASHIER_LINK_REVOKED', 'Este enlace de Caja en Vivo fue revocado o ya no es válido.');
    }

    const releaseSse = acquireSseSlot();
    if (!releaseSse) {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({
        error: {
          code: 'SSE_CAPACITY_POLL_FALLBACK',
          message: 'Alta concurrencia: usando feed condicional temporalmente.',
          poll_interval_ms: 5000
        }
      });
    }

    const timing = jitteredSseTiming();
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    if (!res.writableEnded) res.write(`retry: ${timing.retryMs}\n\n`);

    const writeEvent = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent('connected', { merchant_name: ctx.merchant_name, label: ctx.label, ts: new Date().toISOString() });

    const unsubPay = subscribeMerchantPayments(ctx.merchant_id, (item) => {
      writeEvent('payment', item);
    });
    const unsubRevoke = subscribeCashierRevoked(ctx.merchant_id, () => {
      writeEvent('revoked', { reason: 'CASHIER_LINK_REVOKED' });
      cleanup();
    });
    const unsubShut = onStreamShutdown(() => cleanup());
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 25_000);
    heartbeat.unref?.();
    const serverlessRecycle = process.env.VERCEL
      ? setTimeout(() => {
          if (!res.writableEnded) res.write(': reconnect\n\n');
          cleanup();
        }, timing.recycleMs)
      : null;
    serverlessRecycle?.unref?.();

    let closed = false;
    function cleanup() {
      if (closed) return;
      closed = true;
      releaseSse?.();
      clearInterval(heartbeat);
      if (serverlessRecycle) clearTimeout(serverlessRecycle);
      unsubPay();
      unsubRevoke();
      unsubShut();
      if (!res.writableEnded) res.end();
    }

    req.on('close', cleanup);
    req.on('aborted', cleanup);
  }
);

cashierPageRouter.get(
  '/:token/manifest.webmanifest',
  rateLimit({ name: 'cashier-manifest', windowMs: 60_000, max: 60 }),
  async (req, res) => {
    const token = String(req.params.token || '').trim();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const ctx = await resolveCashierToken(token);
    if (!ctx) {
      return fail(res, 404, 'CASHIER_LINK_REVOKED', 'Este enlace de Caja en Vivo fue revocado o ya no es válido.');
    }
    const encodedToken = encodeURIComponent(token);
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.json({
      name: `${ctx.merchant_name} · ${ctx.label} (Kuota)`,
      short_name: String(ctx.label || 'Caja Kuota').slice(0, 20),
      description: 'Caja en Vivo antifraude Yape y Plin · Solo pagos, sin saldos',
      start_url: `/caja/${encodedToken}`,
      scope: `/caja/${encodedToken}`,
      display: 'standalone',
      orientation: 'portrait',
      background_color: '#E6EDFD',
      theme_color: '#1A3BB0',
      lang: 'es-PE',
      icons: [
        { src: '/brand/LogoKuota_.png', sizes: '528x528', type: 'image/png', purpose: 'any maskable' },
        { src: '/kuota-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }
      ]
    });
  }
);

cashierPageRouter.get(
  '/:token',
  rateLimit({ name: 'cashier-page', windowMs: 60_000, max: 60 }),
  async (req, res) => {
    const token = String(req.params.token || '').trim();
    const ctx = await resolveCashierToken(token);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; font-src 'self'; manifest-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
    );

    if (!ctx) {
      return res.status(404).send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow"><link rel="stylesheet" href="/fonts/kuota-fonts.css"><title>Enlace revocado · Kuota</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:'Inter',system-ui,-apple-system,sans-serif;background:#E6EDFD;color:#0B2545}
.card{max-width:360px;background:#FFFEFF;border:1px solid rgba(175,197,246,.7);border-radius:24px;padding:28px;text-align:center;box-shadow:0 8px 24px rgba(11,37,69,.08)}
h1{font-family:'Plus Jakarta Sans',sans-serif;font-size:19px;font-weight:700;margin:0 0 8px}p{font-size:13.5px;color:#4A5F7E;line-height:1.5;margin:0}</style>
</head><body><div class="card"><h1>Enlace de caja revocado</h1><p>El dueño desactivó este acceso. Pídele el nuevo enlace desde Mostrador en Kuota.</p></div></body></html>`);
    }

    const encodedToken = encodeURIComponent(token);
    const title = `${ctx.merchant_name} · ${ctx.label}`;

    res.send(`<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#E6EDFD">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Caja Kuota">
<link rel="manifest" href="/caja/${encodedToken}/manifest.webmanifest">
<link rel="icon" type="image/png" href="/brand/LogoKuota_.png">
<link rel="icon" type="image/svg+xml" href="/kuota-icon.svg">
<link rel="apple-touch-icon" href="/brand/LogoKuota_.png">
<link rel="stylesheet" href="/fonts/kuota-fonts.css">
<title>${esc(title)} · Caja en Vivo Kuota</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
body{font-family:'Inter',system-ui,-apple-system,sans-serif;background:#E6EDFD;color:#0B2545;padding:max(14px,env(safe-area-inset-top)) 14px max(28px,env(safe-area-inset-bottom));-webkit-font-smoothing:antialiased}
h1,.amt,.btn,.bar b,.verdict,.codebox b{font-family:'Plus Jakarta Sans','Inter',system-ui,sans-serif}
.wrap{max-width:460px;margin:0 auto;display:flex;flex-direction:column;gap:12px}
.hero{background:#1A3BB0;color:#FFFEFF;border-radius:28px;padding:20px;box-shadow:0 8px 24px rgba(11,37,69,.12)}
.hero-top{display:flex;align-items:center;justify-content:space-between;gap:10px}
.pill{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:600;background:rgba(255,254,255,.16);padding:5px 11px;border-radius:999px}
.dot{width:8px;height:8px;border-radius:50%;background:#FFFEFF;animation:pulse 1.6s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
.hero h1{font-size:21px;font-weight:700;letter-spacing:-.02em;margin-top:12px;line-height:1.15}
.hero p{font-size:12.5px;color:#AFC5F6;margin-top:4px}
.bar{background:#FFFEFF;border:1px solid rgba(175,197,246,.65);border-radius:22px;padding:13px 15px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;box-shadow:0 2px 8px rgba(11,37,69,.05)}
.bar b{display:block;font-size:13.5px;font-weight:600}
.bar span{font-size:11.5px;color:#4A5F7E}
.btns{display:flex;flex-wrap:wrap;gap:6px}
.btn{border:1px solid #AFC5F6;background:#E6EDFD;color:#0B2545;border-radius:999px;padding:8px 12px;font-size:11.5px;font-weight:600;cursor:pointer}
.btn.on{background:#1A3BB0;border-color:#1A3BB0;color:#FFFEFF}
.search{width:100%;padding:14px 16px;border-radius:999px;border:1px solid #AFC5F6;background:#FFFEFF;font-size:14px;font-weight:500;color:#0B2545;outline:none}
.search:focus{border-color:#1A3BB0;box-shadow:0 0 0 3px rgba(26,59,176,.14)}
.verdict{border-radius:20px;padding:14px 16px;font-size:13px;font-weight:600;display:none}
.verdict.ok{display:block;background:#1A3BB0;color:#FFFEFF}
.verdict.warn{display:block;background:#D6E3FC;border:1px solid #AFC5F6;color:#0B2545}
.sec{display:flex;align-items:center;justify-content:space-between;font-family:'Plus Jakarta Sans',sans-serif;font-size:12px;font-weight:600;color:#4A5F7E;padding:2px 4px}
.list{display:flex;flex-direction:column;gap:10px}
.item{background:#FFFEFF;border:1px solid rgba(175,197,246,.65);border-radius:22px;padding:15px;display:flex;align-items:center;justify-content:space-between;gap:12px;box-shadow:0 2px 8px rgba(11,37,69,.05)}
.item.fresh{border-color:#1A3BB0;background:#F4F7FE}
.amt{font-size:21px;font-weight:700;font-variant-numeric:tabular-nums;color:#0B2545}
.payer{font-size:13px;font-weight:600;color:#0B2545;margin-top:2px}
.meta{font-size:11.5px;color:#4A5F7E;margin-top:2px}
.codebox{background:#E6EDFD;border:1px solid #AFC5F6;color:#1A3BB0;border-radius:16px;padding:7px 12px;text-align:center;flex-shrink:0}
.codebox small{display:block;font-size:9px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:#4A5F7E}
.codebox b{font-size:18px;font-weight:700}
.empty{background:#FFFEFF;border:1px dashed #AFC5F6;border-radius:22px;padding:28px 18px;text-align:center;font-size:13px;color:#4A5F7E}
.foot{text-align:center;font-size:11.5px;color:#4A5F7E;margin-top:6px}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div class="hero-top">
      <span class="pill"><span class="dot" id="dot"></span> <span id="statusTxt">En vivo</span></span>
      <span class="pill">Solo pagos · Sin saldo</span>
    </div>
    <h1>${esc(ctx.merchant_name)}</h1>
    <p>${esc(ctx.label)} · Verificador antifraude de Yape y Plin</p>
  </div>

  <div class="bar">
    <div>
      <b>Yape Parlante (voz)</b>
      <span>Lee cada pago nuevo en voz alta</span>
    </div>
    <div class="btns">
      <button type="button" class="btn on" id="wakeBtn">Pantalla ON</button>
      <button type="button" class="btn" id="testBtn">Probar</button>
      <button type="button" class="btn on" id="voiceBtn">Voz ON</button>
    </div>
  </div>

  <input id="q" class="search" type="search" inputmode="search" placeholder="Buscar cód. seguridad (ej. 482), monto o nombre…">
  <div id="verdict" class="verdict"></div>

  <div class="sec"><span>Últimos pagos reales de hoy</span><span id="countTxt">0 visibles</span></div>
  <div id="list" class="list"><div class="empty">Cargando pagos en vivo…</div></div>
  <div class="foot" style="display:flex;align-items:center;justify-content:center;gap:7px"><img src="/brand/LogoKuota_.png" alt="Kuota" style="width:18px;height:18px;border-radius:5px;display:block"><span>Acceso revocable por el propietario · Kuota Caja en Vivo</span></div>
</div>

<script>
(function(){
  var FEED_URL = '/api/v1/public/cashier/${encodedToken}/feed';
  var STREAM_URL = '/api/v1/public/cashier/${encodedToken}/stream';
  var items = [];
  var seenIds = {};
  var initialized = false;
  var voiceOn = true;
  var sseConnected = false;
  var sseFallback = false;
  var lastEtag = '';
  var wakeWanted = true;
  var wakeSentinel = null;

  var qEl = document.getElementById('q');
  var listEl = document.getElementById('list');
  var verdictEl = document.getElementById('verdict');
  var countEl = document.getElementById('countTxt');
  var statusEl = document.getElementById('statusTxt');
  var voiceBtn = document.getElementById('voiceBtn');
  var testBtn = document.getElementById('testBtn');
  var wakeBtn = document.getElementById('wakeBtn');

  function updateWakeUi(){
    if (!wakeBtn) return;
    wakeBtn.textContent = wakeWanted ? 'Pantalla ON' : 'Pantalla OFF';
    wakeBtn.classList.toggle('on', wakeWanted);
  }
  function requestWakeLock(){
    if (!wakeWanted || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      if (wakeSentinel && !wakeSentinel.released) return;
      navigator.wakeLock.request('screen').then(function(s){
        wakeSentinel = s;
        s.addEventListener('release', function(){ wakeSentinel = null; });
      }).catch(function(){});
    } catch(_e){}
  }
  function releaseWakeLock(){
    try { if (wakeSentinel) wakeSentinel.release().catch(function(){}); } catch(_e){}
    wakeSentinel = null;
  }
  if (wakeBtn) {
    if (!('wakeLock' in navigator)) {
      wakeBtn.style.display = 'none';
    } else {
      wakeBtn.addEventListener('click', function(){
        wakeWanted = !wakeWanted;
        updateWakeUi();
        if (wakeWanted) requestWakeLock(); else releaseWakeLock();
      });
      document.addEventListener('visibilitychange', function(){
        if (document.visibilityState === 'visible' && wakeWanted) requestWakeLock();
      });
      document.addEventListener('pointerdown', function(){
        if (wakeWanted && !wakeSentinel) requestWakeLock();
      }, { once: true });
      requestWakeLock();
    }
  }

  function escHtml(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  function fmtSoles(c){ return 'S/ ' + (Number(c||0)/100).toLocaleString('es-PE',{minimumFractionDigits:2,maximumFractionDigits:2}); }
  function relTime(iso){
    var sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso))/1000));
    if (sec < 60) return 'Hace ' + sec + ' s';
    var m = Math.floor(sec/60);
    if (m < 60) return 'Hace ' + m + ' min';
    return 'Hace ' + Math.floor(m/60) + ' h';
  }
  function speakPayment(it){
    if (!voiceOn || !('speechSynthesis' in window)) return;
    try {
      var soles = Math.floor(Number(it.amount_cents||0)/100);
      var cents = Number(it.amount_cents||0) % 100;
      var amt = cents > 0 ? (soles + ' soles con ' + cents + ' céntimos') : (soles + ' soles');
      var ch = it.source === 'PLIN' ? 'Plin' : (it.source === 'YAPE' ? 'Yape' : 'Pago');
      var txt = ch + ' recibido de ' + amt;
      if (it.payer_name) txt += ', de ' + it.payer_name;
      if (it.security_code) txt += '. Código ' + String(it.security_code).split('').join(' ');
      window.speechSynthesis.cancel();
      var u = new SpeechSynthesisUtterance(txt);
      u.lang = 'es-PE';
      u.rate = 1.02;
      window.speechSynthesis.speak(u);
    } catch(_e){}
  }

  voiceBtn.addEventListener('click', function(){
    voiceOn = !voiceOn;
    voiceBtn.textContent = voiceOn ? 'Voz ON' : 'Voz OFF';
    voiceBtn.classList.toggle('on', voiceOn);
  });
  testBtn.addEventListener('click', function(){
    speakPayment({ source:'YAPE', amount_cents:2500, payer_name:'Juan Pérez', security_code:'482' });
  });

  function render(){
    var raw = String(qEl.value || '').trim().toLowerCase();
    var num = raw.replace(/[^0-9.]/g,'');
    var filtered = items.filter(function(it){
      if (!raw) return true;
      var sec = String(it.security_code || '').toLowerCase();
      var op = String(it.operation_ref || '').toLowerCase();
      var payer = String(it.payer_name || it.concept || '').toLowerCase();
      var amt = (Number(it.amount_cents||0)/100).toFixed(2);
      return (sec && sec.indexOf(raw) !== -1) || op.indexOf(raw) !== -1 || payer.indexOf(raw) !== -1 || (num && amt.indexOf(num) !== -1);
    });

    if (/^\\d{3,4}$/.test(raw)) {
      var exact = filtered.find(function(it){ return String(it.security_code||'') === raw || String(it.operation_ref||'').endsWith(raw); });
      if (exact) {
        verdictEl.className = 'verdict ok';
        verdictEl.innerHTML = 'Pago real confirmado · Cód. ' + escHtml(raw) + '<br>' + escHtml(fmtSoles(exact.amount_cents)) + ' · ' + escHtml(exact.payer_name || exact.concept || 'Validado');
      } else {
        verdictEl.className = 'verdict warn';
        verdictEl.textContent = 'Código ' + raw + ' no encontrado hoy. Espera unos segundos o verifica que no sea un pantallazo falso.';
      }
    } else {
      verdictEl.className = 'verdict';
      verdictEl.textContent = '';
    }

    countEl.textContent = filtered.length + ' visible(s)';
    if (!filtered.length) {
      listEl.innerHTML = '<div class="empty">' + (raw ? 'Ningún pago de hoy coincide con esa búsqueda.' : 'Esperando pagos… Cada Yape o Plin real aparecerá aquí al instante.') + '</div>';
      return;
    }
    listEl.innerHTML = filtered.map(function(it){
      var codeHtml = it.security_code
        ? '<div class="codebox"><small>Cód. Yape</small><b>' + escHtml(it.security_code) + '</b></div>'
        : '<div class="codebox"><small>Estado</small><b style="font-size:13px">REAL</b></div>';
      return '<div class="item' + (it._fresh ? ' fresh' : '') + '"><div><div class="amt">' + escHtml(fmtSoles(it.amount_cents)) + '</div><div class="payer">' + escHtml(it.payer_name || it.concept || 'Pago validado') + '</div><div class="meta">' + escHtml(it.source) + ' · ' + escHtml(relTime(it.occurred_at)) + '</div></div>' + codeHtml + '</div>';
    }).join('');
  }

  qEl.addEventListener('input', render);

  function poll(){
    var headers = {};
    if (lastEtag) headers['If-None-Match'] = lastEtag;
    fetch(FEED_URL, { headers: headers })
      .then(function(r){
        if (r.status === 304) {
          statusEl.textContent = sseConnected ? 'En vivo' : 'En vivo (auto)';
          return null;
        }
        if (r.status === 404) {
          statusEl.textContent = 'Enlace revocado';
          listEl.innerHTML = '<div class="empty">Este enlace fue desactivado por el propietario.</div>';
          return null;
        }
        var et = r.headers.get('ETag');
        if (et) lastEtag = et;
        return r.json();
      })
      .then(function(data){
        if (!data || !Array.isArray(data.items)) return;
        statusEl.textContent = sseConnected ? 'En vivo' : 'En vivo (auto)';
        var incoming = data.items;
        if (initialized) {
          incoming.forEach(function(it){
            if (!seenIds[it.id]) {
              it._fresh = true;
              speakPayment(it);
            }
          });
        }
        incoming.forEach(function(it){ seenIds[it.id] = true; });
        initialized = true;
        items = incoming;
        render();
      })
      .catch(function(){
        statusEl.textContent = 'Reconectando…';
      });
  }

  function connectStream(){
    if (!('EventSource' in window)) { sseFallback = true; return; }
    try {
      var es = new EventSource(STREAM_URL);
      es.addEventListener('connected', function(){
        sseConnected = true;
        sseFallback = false;
        statusEl.textContent = 'En vivo';
      });
      es.addEventListener('payment', function(ev){
        try {
          var it = JSON.parse(ev.data);
          if (!it || !it.id || seenIds[it.id]) return;
          seenIds[it.id] = true;
          it._fresh = true;
          items = [it].concat(items).slice(0, 30);
          speakPayment(it);
          render();
        } catch(_e){}
      });
      es.addEventListener('revoked', function(){
        sseConnected = false;
        statusEl.textContent = 'Enlace revocado';
        listEl.innerHTML = '<div class="empty">Este enlace fue desactivado por el propietario.</div>';
        es.close();
      });
      es.onerror = function(){
        sseConnected = false;
        sseFallback = true;
        statusEl.textContent = 'En vivo (auto)';
        try { es.close(); } catch(_e){}
        setTimeout(function(){ if (!sseConnected) connectStream(); }, 30000);
      };
    } catch(_e){ sseFallback = true; }
  }

  poll();
  connectStream();
  setInterval(function(){ if (!sseConnected) poll(); }, 5000);
})();
</script>
</body>
</html>`);
  }
);
