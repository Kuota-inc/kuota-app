// Kuota v5.0 · Landing Interactiva de Kuota Agentic Commerce (/agentic) + Captura de comercios (POST /api/v1/public/agentic-leads).
// 100% fiel a la tipografía oficial de Kuota (Plus Jakarta Sans + Inter) y su paleta (#00248b, #1a3bb0, #0b2545, #f9f9ff, #10b981)
// con simulador interactivo en vivo multi-rubro, conector MCP (Claude/ChatGPT/Grok) y registro real en PostgreSQL.
import { Router } from 'express';
import { db } from '../db/database.js';
import { randomId } from '../security/crypto.js';
import { rateLimit } from '../security/guards.js';
import { fail } from '../security/http.js';
import { nowIso } from '../security/time.js';
import { KUOTA_API_VERSION } from '../version.js';
import { requestOrigin } from './store.routes.js';

export const agenticLandingRouter = Router();
export const agenticLeadsPublicRouter = Router();

const leadLimiter = rateLimit({ name: 'agentic-leads', windowMs: 10 * 60_000, max: 15 });

agenticLeadsPublicRouter.post('/agentic-leads', leadLimiter, async (req, res) => {
  const b = (req.body ?? {}) as Record<string, any>;
  const businessName = typeof b.business_name === 'string' ? b.business_name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 90) : '';
  const vertical = ['RESTAURANTES', 'TIENDAS', 'BODEGAS', 'BELLEZA', 'GIMNASIOS', 'SALUD', 'OTRO'].includes(String(b.vertical || '').toUpperCase())
    ? String(b.vertical).toUpperCase()
    : 'OTRO';
  const rawPhone = String(b.whatsapp_phone || '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
  const city = typeof b.city === 'string' ? b.city.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) || 'Lima' : 'Lima';
  const catalogChannel = ['SIN_WEB', 'WHATSAPP', 'SHOPIFY_WOO', 'KUOTA_APP'].includes(String(b.catalog_channel || '').toUpperCase())
    ? String(b.catalog_channel).toUpperCase()
    : 'WHATSAPP';
  const notes = typeof b.notes === 'string' ? b.notes.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 300) || null : null;

  if (businessName.length < 2) {
    return fail(res, 422, 'BUSINESS_NAME_REQUIRED', 'Ingresa el nombre de tu negocio.');
  }
  if (!/^9\d{8}$/.test(rawPhone)) {
    return fail(res, 422, 'PHONE_INVALID', 'Ingresa un celular WhatsApp peruano válido de 9 dígitos.');
  }

  const id = randomId('lead', 8);
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO agentic_merchant_leads (id, business_name, vertical, whatsapp_phone, city, catalog_channel, notes, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'NEW', ?)`
    )
    .run(id, businessName, vertical, `+51${rawPhone}`, city, catalogChannel, notes, ts);

  res.status(201).json({
    id,
    business_name: businessName,
    vertical,
    status: 'NEW',
    message: 'Solicitud recibida. Nuestro equipo de Kuota Agentic Commerce te contactará por WhatsApp en menos de 24 horas.'
  });
});

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

agenticLandingRouter.get('/', (req, res) => {
  const origin = requestOrigin(req);
  const mcpUrl = `${origin}/mcp`;
  const ucpUrl = `${origin}/.well-known/ucp`;
  const safeOrigin = escapeHtml(origin);
  const safeMcpUrl = escapeHtml(mcpUrl);
  const safeUcpUrl = escapeHtml(ucpUrl);
  const mcpUrlJs = JSON.stringify(mcpUrl).replace(/</g, '\\u003c');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; font-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
  );

  res.send(`<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Kuota Agentic Commerce · Convierte conversaciones con agentes en ventas reales</title>
  <meta name="description" content="Infraestructura peruana de comercio agéntico sobre UCP, MCP y mandatos AP2. Conecta tu catálogo a Claude, ChatGPT, Gemini y WhatsApp con cobro directo 360 Pay y boleta SUNAT." />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Kuota" />
  <meta property="og:locale" content="es_PE" />
  <meta property="og:title" content="Kuota Agentic Commerce · Comercio con Agentes de IA en Perú" />
  <meta property="og:description" content="Conecta tu catálogo a WhatsApp, Claude, ChatGPT y Gemini sobre UCP, MCP y mandatos AP2 con cobro directo 360 Pay y boleta SUNAT." />
  <meta property="og:url" content="${safeOrigin}/agentic" />
  <meta property="og:image" content="${safeOrigin}/brand/Kuotafly1_1.png" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="Kuota Agentic Commerce · UCP + MCP + AP2" />
  <meta name="twitter:description" content="Convierte conversaciones con agentes de IA en ventas reales con stock atómico y boleta SUNAT." />
  <meta name="twitter:image" content="${safeOrigin}/brand/Kuotafly1_1.png" />
  <link rel="icon" type="image/png" href="/brand/LogoKuota_.png" />
  <link rel="icon" type="image/svg+xml" href="/kuota-icon.svg" />
  <link rel="apple-touch-icon" href="/brand/LogoKuota_.png" />
  <link rel="stylesheet" href="/fonts/kuota-fonts.css" />
  <style>
    :root {
      --bg: #E6EDFD;
      --surface: #FFFEFF;
      --surface-tint: #F4F7FE;
      --navy: #0B2545;
      --legacy-navy: #00248b;
      --royal: #1A3BB0;
      --bright: #1A3BB0;
      --ink: #0B2545;
      --muted: #4A5F7E;
      --line: rgba(175, 197, 246, 0.65);
      --line-strong: #AFC5F6;
      --soft: #E6EDFD;
      --emerald: #1A3BB0;
      --emerald-dark: #0B2545;
      --emerald-soft: #D6E3FC;
      --ease: cubic-bezier(.16, 1, .3, 1);
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      font-family: 'Plus Jakarta Sans', 'Inter', system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--ink);
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
    }
    p, input, select, textarea, li { font-family: 'Inter', 'Plus Jakarta Sans', system-ui, sans-serif; }
    a { color: inherit; }

    @keyframes fadeUp { from { opacity: 0; transform: translateY(18px); } to { opacity: 1; transform: translateY(0); } }
    @keyframes drawLine { from { stroke-dashoffset: 340; } to { stroke-dashoffset: 0; } }
    @keyframes flowDash { to { stroke-dashoffset: -48; } }
    @keyframes ping { 0% { transform: scale(1); opacity: .75; } 80%, 100% { transform: scale(2.4); opacity: 0; } }
    @keyframes arrive { from { opacity: 0; transform: translateY(10px) scale(.98); } to { opacity: 1; transform: translateY(0) scale(1); } }
    @keyframes typing { 0%, 60%, 100% { transform: translateY(0); opacity: .4; } 30% { transform: translateY(-4px); opacity: 1; } }
    @keyframes marquee { from { transform: translateX(0); } to { transform: translateX(-50%); } }
    @keyframes modalIn { from { opacity: 0; transform: scale(.96) translateY(14px); } to { opacity: 1; transform: scale(1) translateY(0); } }

    .wrap { max-width: 1140px; margin: 0 auto; padding: 0 22px; }

    /* Floating Kuota Navbar */
    .nav-outer { position: sticky; top: 14px; z-index: 40; padding: 0 18px; }
    .nav {
      max-width: 1140px; margin: 0 auto;
      background: rgba(255,254,255,.94); backdrop-filter: blur(12px);
      border: 1px solid var(--line); border-radius: 999px;
      padding: 10px 20px; display: flex; align-items: center; justify-content: space-between; gap: 16px;
      box-shadow: 0 8px 24px rgba(11, 37, 69, .08);
    }
    .brand { display: flex; align-items: center; gap: 10px; text-decoration: none; }
    .brand-logo { height: 28px; width: auto; display: block; object-fit: contain; }
    .brand-ico { width: 36px; height: 36px; border-radius: 10px; object-fit: contain; display: block; }
    .site-foot { max-width: 1120px; margin: 0 auto 48px; padding: 20px 24px 0; border-top: 1px solid var(--line); display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; font-size: 12.5px; color: var(--muted); }
    .site-foot a { color: var(--muted); text-decoration: none; font-weight: 600; }
    .site-foot a:hover { color: var(--royal); }
    .site-foot-links { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
    .brand-text { font-weight: 700; font-size: 18px; letter-spacing: -.025em; color: var(--ink); }
    .brand-tag { font-size: 11px; font-weight: 600; color: var(--royal); background: var(--soft); border: 1px solid var(--line-strong); padding: 4px 10px; border-radius: 999px; }
    .nav-links { display: flex; align-items: center; gap: 22px; font-size: 13.5px; font-weight: 600; color: var(--muted); }
    .nav-links a { text-decoration: none; transition: color .16s; }
    .nav-links a:hover { color: var(--ink); }
    .nav-cta { display: flex; align-items: center; gap: 10px; }

    .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 11px 22px; border-radius: 999px; font-size: 13.5px; font-weight: 600; border: 1px solid transparent; cursor: pointer; text-decoration: none; transition: transform .18s var(--ease), box-shadow .18s var(--ease), background .15s, border-color .15s; }
    .btn:hover { transform: translateY(-1px); }
    .btn:active { transform: scale(.97); }
    .btn-primary { background: var(--royal); color: #FFFEFF; box-shadow: 0 8px 20px rgba(26, 59, 176, .22); }
    .btn-primary:hover { background: var(--navy); box-shadow: 0 10px 24px rgba(11, 37, 69, .24); }
    .btn-outline { background: #FFFEFF; color: var(--ink); border-color: var(--line-strong); }
    .btn-outline:hover { background: var(--soft); border-color: var(--royal); }
    .btn-emerald { background: var(--royal); color: #FFFEFF; box-shadow: 0 8px 20px rgba(26, 59, 176, .22); }
    .btn-sm { padding: 8px 16px; font-size: 12.5px; border-radius: 999px; }

    /* Hero */
    .hero { padding: 62px 0 46px; text-align: center; animation: fadeUp .52s var(--ease) both; }
    .eyebrow { display: inline-flex; align-items: center; gap: 8px; padding: 6px 14px; border-radius: 999px; background: #fff; border: 1px solid var(--line); font-size: 12px; font-weight: 800; color: var(--navy); letter-spacing: .02em; box-shadow: 0 4px 12px rgba(0,36,139,.05); }
    .live-dot { width: 8px; height: 8px; border-radius: 99px; background: var(--emerald); position: relative; display: inline-block; }
    .live-dot::after { content: ''; position: absolute; inset: 0; border-radius: 99px; background: var(--emerald); animation: ping 2s cubic-bezier(0,0,.2,1) infinite; }
    h1 { font-size: clamp(34px, 5.2vw, 58px); font-weight: 800; letter-spacing: -.035em; line-height: 1.08; margin: 20px auto 16px; max-width: 860px; color: var(--ink); }
    .hl { color: var(--royal); position: relative; display: inline-block; }
    .hl svg { position: absolute; left: 0; bottom: -8px; width: 100%; height: 12px; overflow: visible; }
    .hl path { stroke: var(--emerald); stroke-width: 4; stroke-linecap: round; fill: none; stroke-dasharray: 340; stroke-dashoffset: 0; animation: drawLine 1.4s var(--ease) .2s both; }
    .hero-sub { max-width: 680px; margin: 0 auto 28px; font-size: 16.5px; color: var(--muted); line-height: 1.6; }
    .hero-actions { display: flex; justify-content: center; gap: 12px; flex-wrap: wrap; }
    .hero-note { margin-top: 16px; font-size: 12.5px; font-weight: 600; color: var(--muted); }

    /* Interactive Demo Split (Alter-inspired, 100% Kuota Peru) */
    .demo-section { padding: 26px 0 64px; }
    .demo-shell {
      background: #fff; border: 1px solid var(--line); border-radius: 26px; padding: 26px;
      box-shadow: 0 20px 54px rgba(0, 36, 139, .08); animation: fadeUp .55s var(--ease) .1s both;
    }
    .demo-top { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin-bottom: 20px; padding-bottom: 16px; border-bottom: 1px solid var(--line); }
    .tabs { display: flex; gap: 8px; flex-wrap: wrap; }
    .tab-btn { border: 1px solid var(--line-strong); background: var(--surface-tint); color: var(--muted); padding: 8px 15px; border-radius: 999px; font-size: 12.5px; font-weight: 800; cursor: pointer; transition: all .18s var(--ease); }
    .tab-btn.on { background: var(--navy); color: #fff; border-color: var(--navy); box-shadow: 0 6px 14px rgba(0,36,139,.18); }
    .demo-grid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr); gap: 22px; align-items: stretch; }
    .chat-pane { background: var(--surface-tint); border: 1px solid var(--line); border-radius: 20px; padding: 18px; display: flex; flex-direction: column; justify-content: space-between; min-height: 390px; }
    .chat-head { display: flex; align-items: center; justify-content: space-between; padding-bottom: 12px; margin-bottom: 12px; border-bottom: 1px solid var(--line); font-size: 12.5px; font-weight: 800; color: var(--navy); }
    .chat-feed { display: flex; flex-direction: column; gap: 10px; flex: 1; }
    .bubble { max-width: 88%; padding: 11px 14px; border-radius: 16px; font-size: 13px; line-height: 1.48; animation: arrive .36s var(--ease) both; }
    .bubble.user { align-self: flex-end; background: var(--navy); color: #fff; border-bottom-right-radius: 4px; }
    .bubble.agent { align-self: flex-start; background: #fff; color: var(--ink); border: 1px solid var(--line); border-bottom-left-radius: 4px; box-shadow: 0 3px 10px rgba(11,37,69,.05); }
    .bubble.confirm { align-self: center; background: var(--emerald-soft); color: var(--emerald-dark); border: 1px solid #a7f3d0; font-weight: 800; font-size: 12px; padding: 7px 14px; border-radius: 999px; }
    .quote-card { margin-top: 8px; padding: 10px 12px; border-radius: 12px; background: var(--soft); border: 1px solid #d4e0ff; }
    .rail-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
    .rail-btn { border: 1px solid var(--line-strong); background: #fff; color: var(--navy); padding: 6px 11px; border-radius: 9px; font-size: 11.5px; font-weight: 800; cursor: pointer; transition: all .15s; }
    .rail-btn:hover, .rail-btn.picked { background: var(--navy); color: #fff; border-color: var(--navy); }
    .dots { display: inline-flex; gap: 4px; padding: 8px 12px; background: #fff; border: 1px solid var(--line); border-radius: 14px; align-self: flex-start; }
    .dots span { width: 6px; height: 6px; border-radius: 99px; background: var(--royal); animation: typing 1s infinite; }
    .dots span:nth-child(2) { animation-delay: .15s; }
    .dots span:nth-child(3) { animation-delay: .3s; }

    /* Live Merchant Side Pane */
    .merchant-pane {
      background: linear-gradient(155deg, #00248b 0%, #0b2545 85%);
      color: #fff; border-radius: 20px; padding: 20px; display: flex; flex-direction: column; justify-content: space-between;
    }
    .m-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .m-pill { font-size: 11px; font-weight: 800; background: rgba(16,185,129,.22); color: #6ee7b7; border: 1px solid rgba(110,231,183,.35); padding: 4px 10px; border-radius: 999px; }
    .m-order { background: rgba(255,255,255,.08); border: 1px solid rgba(255,255,255,.16); border-radius: 16px; padding: 16px; margin-top: 14px; }
    .m-steps { display: grid; gap: 8px; margin-top: 14px; }
    .m-step { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; border-radius: 12px; background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.10); font-size: 12.5px; font-weight: 700; opacity: .55; transition: all .3s var(--ease); }
    .m-step.active { opacity: 1; background: rgba(16,185,129,.18); border-color: rgba(110,231,183,.45); }
    .m-meta { margin-top: 14px; font-size: 12px; color: #bfdbfe; line-height: 1.5; }

    /* Payment Rails Marquee */
    .marquee-wrap { overflow: hidden; mask-image: linear-gradient(90deg, transparent, #000 8%, #000 92%, transparent); padding: 18px 0 42px; }
    .marquee-track { display: flex; gap: 14px; width: max-content; animation: marquee 32s linear infinite; }
    .marquee-wrap:hover .marquee-track { animation-play-state: paused; }
    .rail-tile { background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: 14px 22px; min-width: 168px; text-align: center; font-weight: 800; font-size: 13.5px; color: var(--navy); box-shadow: 0 3px 10px rgba(0,36,139,.04); }
    .rail-tile small { display: block; font-size: 11px; font-weight: 600; color: var(--muted); margin-top: 3px; }

    /* Protocol 4-Step Section */
    .section { padding: 52px 0; }
    .sec-head { text-align: center; max-width: 700px; margin: 0 auto 36px; }
    .sec-tag { font-size: 11.5px; font-weight: 800; text-transform: uppercase; letter-spacing: .07em; color: var(--royal); }
    h2 { font-size: clamp(26px, 3.6vw, 38px); font-weight: 800; letter-spacing: -.03em; margin: 8px 0 10px; color: var(--ink); }
    .sec-head p { font-size: 15px; color: var(--muted); margin: 0; line-height: 1.6; }

    .proto-wire { width: 100%; height: 22px; display: block; margin-bottom: 12px; }
    .proto-wire line { stroke: var(--royal); stroke-width: 2.2; stroke-dasharray: 7 7; opacity: .55; animation: flowDash 2s linear infinite; }
    .steps-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
    .step-card { background: #fff; border: 1px solid var(--line); border-radius: 20px; padding: 22px; transition: transform .22s var(--ease), box-shadow .22s var(--ease), border-color .2s; }
    .step-card:hover { transform: translateY(-4px); box-shadow: 0 16px 34px rgba(0,36,139,.09); border-color: #b6ccfd; }
    .step-num { font-size: 12px; font-weight: 800; color: var(--royal); background: var(--soft); display: inline-block; padding: 4px 10px; border-radius: 999px; margin-bottom: 12px; }
    .step-card h3 { margin: 0 0 8px; font-size: 17px; font-weight: 800; color: var(--ink); }
    .step-card p { margin: 0 0 12px; font-size: 13px; color: var(--muted); line-height: 1.55; }
    .tools-list { display: flex; flex-wrap: wrap; gap: 5px; }
    .tool-tag { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; font-weight: 700; color: var(--navy); background: var(--surface-tint); border: 1px solid var(--line); padding: 3px 7px; border-radius: 7px; }

    /* Adapters + AP2 */
    .adapters-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; }
    .adapter-card { background: #fff; border: 1px solid var(--line); border-radius: 20px; padding: 24px; transition: transform .22s var(--ease), box-shadow .22s var(--ease); }
    .adapter-card:hover { transform: translateY(-3px); box-shadow: 0 14px 30px rgba(0,36,139,.08); }
    .adapter-card h3 { margin: 8px 0 8px; font-size: 18px; font-weight: 800; }
    .adapter-card p { margin: 0; font-size: 13.5px; color: var(--muted); line-height: 1.6; }

    /* Dark CTA Footer */
    .cta-box {
      margin: 24px 0 56px;
      background: linear-gradient(135deg, #00248b 0%, #1a3bb0 60%, #254bdb 100%);
      color: #fff; border-radius: 26px; padding: 44px 32px; text-align: center;
      box-shadow: 0 22px 54px rgba(0, 36, 139, .24);
    }
    .cta-box h2 { color: #fff; margin-bottom: 12px; }
    .cta-box p { color: #dbeafe; max-width: 620px; margin: 0 auto 24px; font-size: 15px; line-height: 1.6; }
    .code-strip { display: inline-flex; align-items: center; gap: 10px; background: rgba(11,37,69,.55); border: 1px solid rgba(255,255,255,.22); border-radius: 12px; padding: 10px 14px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; margin-bottom: 22px; flex-wrap: wrap; justify-content: center; }

    /* Modal */
    .modal-bg { position: fixed; inset: 0; background: rgba(11,37,69,.56); backdrop-filter: blur(5px); display: none; align-items: center; justify-content: center; padding: 18px; z-index: 80; }
    .modal-bg.open { display: flex; }
    .modal { background: #fff; border: 1px solid var(--line); border-radius: 22px; width: 100%; max-width: 500px; padding: 26px; box-shadow: 0 26px 70px rgba(0,0,0,.22); animation: modalIn .28s var(--ease) both; max-height: 92vh; overflow-y: auto; }
    .modal h3 { margin: 0 0 6px; font-size: 20px; font-weight: 800; color: var(--ink); }
    .field { margin-bottom: 13px; }
    .field label { display: block; font-size: 12px; font-weight: 700; color: var(--muted); margin-bottom: 5px; }
    .input, .select, .textarea { width: 100%; padding: 10px 12px; border: 1px solid var(--line-strong); border-radius: 11px; font-size: 13.5px; color: var(--ink); background: #fff; }
    .input:focus, .select:focus, .textarea:focus { outline: none; border-color: var(--royal); box-shadow: 0 0 0 3px rgba(26,59,176,.12); }

    @media (max-width: 960px) {
      .nav-links { display: none; }
      .demo-grid, .steps-4, .adapters-grid { grid-template-columns: 1fr; }
    }
    @media (max-width: 640px) {
      .nav-outer { padding: 0 10px; }
      .nav { padding: 8px 12px; gap: 8px; flex-wrap: wrap; border-radius: 22px; }
      .brand-tag { display: none; }
      .brand-logo { height: 24px; }
      .nav-cta { gap: 6px; margin-left: auto; }
      .nav-cta .btn-sm { padding: 7px 11px; font-size: 11.5px; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
    }
  </style>
</head>
<body>
  <div class="nav-outer">
    <nav class="nav">
      <a class="brand" href="/agentic">
        <img class="brand-logo" src="/brand/KuotaLogotipo.png" alt="Kuota" />
        <span class="brand-tag">Agentic Commerce</span>
      </a>
      <div class="nav-links">
        <a href="#demo">Demostración</a>
        <a href="#protocolo">Protocolo UCP / MCP</a>
        <a href="#adaptadores">Comercios y AP2</a>
        <a href="/studio">Kuota Studio PC</a>
      </div>
      <div class="nav-cta">
        <button type="button" class="btn btn-outline btn-sm" id="btnOpenMcp">Conectar agente MCP</button>
        <button type="button" class="btn btn-primary btn-sm" id="btnOpenLead">Abrir mi canal</button>
      </div>
    </nav>
  </div>

  <section class="hero wrap">
    <div class="eyebrow"><span class="live-dot"></span> KUOTA AGENTIC COMMERCE · PERÚ (UCP + MCP + AP2)</div>
    <h1>Convierte conversaciones con agentes en <span class="hl">ventas reales.<svg viewBox="0 0 320 14" preserveAspectRatio="none"><path d="M3 10 C 90 2, 230 2, 317 9"/></svg></span></h1>
    <p class="hero-sub">
      Haz que tu negocio reciba compras directas desde WhatsApp, Claude, ChatGPT, Gemini y el Agente Kuota. Un solo catálogo con stock atómico, cobro directo 360 Pay (Yape, Plin y bancos) y boleta electrónica SUNAT automática.
    </p>
    <div class="hero-actions">
      <button type="button" class="btn btn-primary" id="btnHeroLead">Abrir mi canal de agentes</button>
      <a class="btn btn-outline" href="#demo">Ver demostración interactiva ↓</a>
      <a class="btn btn-outline" href="/studio">Entrar a Kuota Studio</a>
    </div>
    <p class="hero-note">El comercio siempre vende y cobra directo en 48 h hábiles. Kuota nunca custodia tu dinero.</p>
  </section>

  <section id="demo" class="demo-section wrap">
    <div class="demo-shell">
      <div class="demo-top">
        <div class="tabs">
          <button type="button" class="tab-btn on" data-sc="almuerzo">Almuerzo Miraflores</button>
          <button type="button" class="tab-btn" data-sc="moda">Moda Gamarra</button>
          <button type="button" class="tab-btn" data-sc="bodega">Bodega de barrio</button>
        </div>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn btn-outline btn-sm" id="btnTogglePause">Pausar</button>
          <button type="button" class="btn btn-outline btn-sm" id="btnReplayDemo">Volver a probar</button>
        </div>
      </div>

      <div class="demo-grid">
        <div class="chat-pane">
          <div class="chat-head">
            <span id="chatChannelLabel">Agente Kuota · WhatsApp / MCP</span>
            <span style="font-size:11px;color:var(--emerald-dark);background:var(--emerald-soft);padding:3px 9px;border-radius:999px">Stock en vivo</span>
          </div>
          <div class="chat-feed" id="chatFeed"></div>
        </div>

        <div class="merchant-pane">
          <div>
            <div class="m-head">
              <strong style="font-size:15px">Mi negocio en Kuota</strong>
              <span class="m-pill">Comercio conectado</span>
            </div>
            <div class="m-order">
              <div style="font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#93c5fd;font-weight:800" id="mStoreName">Cocina Miraflores</div>
              <div style="font-size:18px;font-weight:800;margin-top:4px" id="mOrderTitle">Esperando solicitud del agente…</div>
              <div style="font-size:13px;color:#dbeafe;margin-top:4px" id="mOrderMeta">Catálogo sincronizado por SSE y MCP</div>
            </div>
            <div class="m-steps">
              <div class="m-step" id="ms1"><span>1. Descubrimiento y stock real (MCP)</span><span>UCP</span></div>
              <div class="m-step" id="ms2"><span>2. Confirmación del comprador + pago</span><span id="ms2Rail">Yape / 360 Pay</span></div>
              <div class="m-step" id="ms3"><span>3. Aprobación por WhatsApp (responde "1")</span><span>Naked Commerce</span></div>
              <div class="m-step" id="ms4"><span>4. Boleta SUNAT + sync App y Studio</span><span>Listo</span></div>
            </div>
          </div>
          <div class="m-meta">
            Trazabilidad completa: intención inicial, aprobación humana o mandato AP2 firmado, comprobante y confirmación del comercio en un solo registro.
          </div>
        </div>
      </div>
    </div>
  </section>

  <div class="marquee-wrap">
    <div class="marquee-track">
      <div class="rail-tile">Yape<small>Validación instantánea</small></div>
      <div class="rail-tile">Plin<small>Interbank · BBVA · Scotiabank</small></div>
      <div class="rail-tile">360 Pay<small>Liquidación 48 h sin custodia</small></div>
      <div class="rail-tile">Mandatos AP2<small>Pago delegado firmado HMAC</small></div>
      <div class="rail-tile">Boleta SUNAT<small>Emisión automática por pedido</small></div>
      <div class="rail-tile">Claude · ChatGPT · Grok<small>Conector HTTP MCP nativo</small></div>
      <div class="rail-tile">Yape<small>Validación instantánea</small></div>
      <div class="rail-tile">Plin<small>Interbank · BBVA · Scotiabank</small></div>
      <div class="rail-tile">360 Pay<small>Liquidación 48 h sin custodia</small></div>
      <div class="rail-tile">Mandatos AP2<small>Pago delegado firmado HMAC</small></div>
      <div class="rail-tile">Boleta SUNAT<small>Emisión automática por pedido</small></div>
      <div class="rail-tile">Claude · ChatGPT · Grok<small>Conector HTTP MCP nativo</small></div>
    </div>
  </div>

  <section id="protocolo" class="section wrap">
    <div class="sec-head">
      <span class="sec-tag">Arquitectura abierta · Estándar UCP + MCP + AP2</span>
      <h2>Un flujo con estado de principio a fin</h2>
      <p>Porque las llamadas MCP no tienen estado por sí solas, Kuota mantiene el grafo relacional completo: <strong>Persona ↔ Comercio ↔ Checkout ↔ Pedido ↔ Boleta</strong>.</p>
    </div>
    <svg class="proto-wire" viewBox="0 0 1000 22" preserveAspectRatio="none"><line x1="40" y1="11" x2="960" y2="11"/></svg>
    <div class="steps-4">
      <div class="step-card">
        <span class="step-num">01 · Pedir en Claude / LLM</span>
        <h3>1 sola tool de búsqueda</h3>
        <p>El usuario pide cualquier producto en lenguaje natural y el LLM consulta stock real en comercios peruanos verificados.</p>
        <div class="tools-list"><span class="tool-tag">kuota_search_products</span><span class="tool-tag">/.well-known/ucp</span></div>
      </div>
      <div class="step-card">
        <span class="step-num">02 · Confirmar elección</span>
        <h3>Botón de Pago en cualquier LLM</h3>
        <p>El comprador confirma su opción y el agente renderiza al instante la tarjeta interactiva MCP Apps y el Botón de Pago 360 Pay.</p>
        <div class="tools-list"><span class="tool-tag">kuota_confirm_order</span><span class="tool-tag">ui://kuota/checkout-card.html</span></div>
      </div>
      <div class="step-card">
        <span class="step-num">03 · Pagar sin custodia</span>
        <h3>360 Pay · Yape, Plin o Banco</h3>
        <p>El usuario toca el Botón de Pago y aprueba en su banco o Yape respetando sus topes configurados con PIN o mandato AP2.</p>
        <div class="tools-list"><span class="tool-tag">/pay/order/:id</span><span class="tool-tag">360 Pay</span><span class="tool-tag">ap2/2026-01</span></div>
      </div>
      <div class="step-card">
        <span class="step-num">04 · Boleta + Orden</span>
        <h3>Conciliación instantánea</h3>
        <p>El comercio aprueba desde la app, Studio PC o respondiendo "1" en WhatsApp. Stock y boleta electrónica SUNAT listos al segundo.</p>
        <div class="tools-list"><span class="tool-tag">kuota_order_status</span><span class="tool-tag">Boleta SUNAT</span><span class="tool-tag">WhatsApp "1/2"</span></div>
      </div>
    </div>
  </section>

  <section id="adaptadores" class="section wrap">
    <div class="sec-head">
      <span class="sec-tag">Conectividad para cada tipo de comercio</span>
      <h2>Desde una bodega en WhatsApp hasta marcas con catálogo completo</h2>
      <p>Tu operación no tiene que cambiar: Kuota se adapta a cómo vendes hoy.</p>
    </div>
    <div class="adapters-grid">
      <div class="adapter-card">
        <span class="step-num">Nivel 1 · Naked Commerce</span>
        <h3>Opera todo desde tu WhatsApp</h3>
        <p>Sin necesidad de web propia. Recibes el pedido pagado directo en tu WhatsApp y respondes <strong>1</strong> para aceptar, <strong>2</strong> para rechazar o <strong>3</strong> cuando salga a entrega.</p>
      </div>
      <div class="adapter-card">
        <span class="step-num">Nivel 2 · Kuota Store Studio PC</span>
        <h3>Editor visual + sincronización SSE</h3>
        <p>Personaliza tu tienda <code>/t/tu-negocio</code> desde computadora con colecciones, fotos HD y precios de oferta, sincronizada en menos de 100 ms con tu app Android.</p>
      </div>
      <div class="adapter-card">
        <span class="step-num">Nivel 3 · Conector BYO-Agent</span>
        <h3>Trae tu propio Claude, ChatGPT o Grok</h3>
        <p>Los compradores Kuota generan su token personal <code>kbm_...</code> desde la app para que su asistente favorito busque, cotice y pague con su saldo y controles.</p>
      </div>
      <div class="adapter-card">
        <span class="step-num">Nivel 4 · Mandatos Delegados AP2</span>
        <h3>Autorización criptográfica revocable</h3>
        <p>Firmados con PIN y HMAC-SHA256: defines tope por pedido, tope mensual, rubros permitidos y revocas en un toque sin ceder el control de tu dinero.</p>
      </div>
    </div>
  </section>

  <section class="wrap">
    <div class="cta-box">
      <div style="display:flex;justify-content:center;margin-bottom:14px">
        <img class="brand-ico" src="/brand/LogoKuota_.png" alt="Kuota" style="width:46px;height:46px;border-radius:13px;border:1px solid rgba(255,255,255,.22)" />
      </div>
      <h2>Conecta tu comercio o tu agente hoy mismo</h2>
      <p>Servidor HTTP MCP remoto y descubrimiento UCP ya activos en producción para comercios verificados de todo el Perú.</p>
      <div class="code-strip">
        <span>MCP: <strong>${safeMcpUrl}</strong></span>
        <button type="button" class="btn btn-sm" style="background:#fff;color:var(--navy)" id="btnCopyMcpFoot">Copiar URL MCP</button>
      </div>
      <div class="hero-actions">
        <button type="button" class="btn btn-emerald" id="btnFootLead">Conectar mi negocio</button>
        <a class="btn btn-outline" style="background:#fff;color:var(--navy)" href="/agentic/sandbox">Probar Sandbox Interactivo →</a>
        <a class="btn btn-outline" style="background:#fff;color:var(--navy)" href="/studio">Abrir Kuota Studio PC</a>
      </div>
    </div>
  </section>

  <footer class="site-foot">
    <div style="display:flex;align-items:center;gap:12px">
      <img src="/brand/KuotaLogotipo.png" alt="Kuota" style="height:22px;width:auto;display:block" />
      <span>© ${new Date().getFullYear()} Kuota · Infraestructura de Comercio Agéntico Perú</span>
    </div>
    <div class="site-foot-links">
      <a href="/agentic/sandbox">Sandbox Cliente ↔ Comercio</a>
      <a href="/studio">Kuota Studio</a>
      <a href="/.well-known/ucp">UCP v${KUOTA_API_VERSION}</a>
      <a href="/legal/privacidad">Privacidad</a>
      <a href="/legal/terminos">Términos</a>
      <a href="/legal/transferencias-internacionales">Flujo Internacional</a>
      <a href="/legal/rnpdp">Bancos RNPDP</a>
      <a href="/libro-de-reclamaciones">Libro de Reclamaciones</a>
    </div>
  </footer>

  <!-- Modal Conectar Agente MCP (Claude / ChatGPT / Grok) -->
  <div class="modal-bg" id="mcpModal">
    <div class="modal">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <h3>Conectar tu agente por MCP</h3>
        <button type="button" class="btn btn-outline btn-sm" data-close>Cerrar</button>
      </div>
      <p style="font-size:13px;color:var(--muted);margin:0 0 14px;line-height:1.5">
        Conecta Claude, ChatGPT, Grok o cualquier cliente MCP remoto al servidor oficial de Kuota Agentic Commerce.
      </p>
      <div class="field">
        <label>Conector MCP para Comercios (con Login OAuth 2.1 automático)</label>
        <div style="display:flex;gap:8px">
          <input class="input" readonly value="${safeOrigin}/mcp/store" />
          <button type="button" class="btn btn-primary btn-sm" data-copy="${safeOrigin}/mcp/store">Copiar</button>
        </div>
      </div>
      <div class="field">
        <label>Servidor MCP público / Compradores (HTTP Streamable)</label>
        <div style="display:flex;gap:8px">
          <input class="input" readonly value="${safeOrigin}/mcp" />
          <button type="button" class="btn btn-outline btn-sm" data-copy="${safeOrigin}/mcp">Copiar</button>
        </div>
      </div>
      <div class="field">
        <label>Manifiesto UCP</label>
        <div style="display:flex;gap:8px">
          <input class="input" readonly value="${safeUcpUrl}" />
          <button type="button" class="btn btn-outline btn-sm" data-copy="${safeUcpUrl}">Copiar</button>
        </div>
      </div>
      <div class="field">
        <label>JSON listo para Claude Desktop / Cursor (<code>mcp.json</code>)</label>
        <div style="display:flex;gap:8px">
          <input class="input" readonly value='{"mcpServers":{"kuota":{"url":"${safeOrigin}/mcp","headers":{"Authorization":"Bearer <tu_token_kbm>"}}}}' />
          <button type="button" class="btn btn-outline btn-sm" data-copy='{"mcpServers":{"kuota":{"url":"${safeOrigin}/mcp","headers":{"Authorization":"Bearer <tu_token_kbm>"}}}}'>Copiar JSON</button>
        </div>
      </div>
      <div style="background:var(--surface-tint);border:1px solid var(--line);border-radius:14px;padding:14px;font-size:12.5px;color:var(--ink);line-height:1.6">
        <strong>Flujo Unificado para Compradores (2 pasos → Botón de Pago):</strong> pide un producto en Claude/ChatGPT (<code>kuota_search_products</code>), confirma tu elección y el agente renderiza automáticamente el <strong>Botón de Pago 360 Pay</strong> (<code>kuota_confirm_order</code> + MCP App <code>ui://kuota/checkout-card.html</code>).<br/>
        <strong>Para comercios (OAuth 2.1):</strong> pega <code>${safeOrigin}/mcp/store</code> → autoriza con Celular + PIN para gestionar catálogo, hasta 100 productos en lote, fotos y conciliación.<br/>
        <strong>Herramientas activas (28):</strong> 3 tools unificadas con Botón de Pago universal + 14 operaciones UCP/AP2 + 11 tools administrativas de comercio.
      </div>
    </div>
  </div>

  <!-- Modal Onboarding Comercio -->
  <div class="modal-bg" id="leadModal">
    <div class="modal">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <h3>Cuéntanos qué vendes y cómo operas</h3>
        <button type="button" class="btn btn-outline btn-sm" data-close>Cerrar</button>
      </div>
      <p style="font-size:13px;color:var(--muted);margin:0 0 16px;line-height:1.5">
        Activamos tu catálogo en Kuota Agentic Commerce con cobro directo 360 Pay y boleta SUNAT.
      </p>
      <form id="leadForm">
        <div class="field"><label>Nombre de tu negocio</label><input class="input" id="ldName" required placeholder="Ej. Modas Ana Gamarra" /></div>
        <div class="field">
          <label>Rubro</label>
          <select class="select" id="ldVert">
            <option value="RESTAURANTES">Restaurantes y comida</option>
            <option value="TIENDAS">Moda, calzado y tiendas</option>
            <option value="BODEGAS">Bodegas y mercado</option>
            <option value="BELLEZA">Peluquerías y belleza</option>
            <option value="GIMNASIOS">Gimnasios y estudios</option>
            <option value="SALUD">Salud y consultorios</option>
            <option value="OTRO">Otro rubro</option>
          </select>
        </div>
        <div class="field"><label>Celular WhatsApp (9 dígitos)</label><input class="input" id="ldPhone" required inputmode="numeric" maxlength="9" placeholder="987654321" /></div>
        <div class="field">
          <label>¿Cómo recibes pedidos hoy?</label>
          <select class="select" id="ldChan">
            <option value="WHATSAPP">Solo por WhatsApp (Naked Commerce)</option>
            <option value="KUOTA_APP">Ya uso la app Kuota</option>
            <option value="SHOPIFY_WOO">Tengo tienda Shopify / WooCommerce</option>
            <option value="SIN_WEB">Venta física en tienda</option>
          </select>
        </div>
        <div class="field"><label>Distrito / Ciudad</label><input class="input" id="ldCity" value="Lima" /></div>
        <div id="ldMsg" style="font-size:12.5px;font-weight:700;margin-bottom:10px;display:none"></div>
        <button type="submit" class="btn btn-primary" style="width:100%" id="ldSubmit">Solicitar activación</button>
      </form>
    </div>
  </div>

  <script>
    const SCENARIOS = {
      almuerzo: {
        channel: 'WhatsApp · Agente Kuota',
        store: 'Cocina Miraflores · RUC verificado',
        prompt: 'Quiero dos bowls vegetarianos para recoger hoy a la 1:00 p.m. en Miraflores.',
        quoteTitle: '2x Bowl Andino Vegetariano',
        quotePrice: 'S/ 48.00 (IGV incl.)',
        quoteSub: 'Recojo en tienda · Listo en 25 min · Stock verificado',
        orderTitle: 'Pedido #ord_88a4 · S/ 48.00',
        orderMeta: '2x Bowl Andino · Recojo 1:00 p.m. · Boleta B001-00412'
      },
      moda: {
        channel: 'Claude MCP · Conector personal kbm_',
        store: 'Modas Ana Gamarra · RUC verificado',
        prompt: 'Busco una casaca denim talla M hasta S/ 130 con delivery hoy a San Isidro.',
        quoteTitle: 'Casaca Denim Premium · Talla M',
        quotePrice: 'S/ 120.00 + S/ 10.00 envío',
        quoteSub: 'Delivery local 2–4 h · 6 unidades en stock real',
        orderTitle: 'Pedido #ord_91c2 · S/ 130.00',
        orderMeta: 'Casaca Denim M · Delivery San Isidro · Boleta B001-00891'
      },
      bodega: {
        channel: 'ChatGPT MCP · Mandato AP2 activo',
        store: 'Bodega San Borja · Naked Commerce',
        prompt: 'Necesito café pasado, leche y fruta para esta semana. Usa mi mandato diario AP2.',
        quoteTitle: 'Canasta Semanal Café + Fruta',
        quotePrice: 'S/ 64.50 (Mandato AP2 verificado)',
        quoteSub: 'Autorizado dentro de tu tope diario S/ 150 · Envío gratis',
        orderTitle: 'Pedido #ord_74f9 · S/ 64.50',
        orderMeta: 'Canasta Semanal · Pagado vía AP2 · Boleta B001-01024'
      }
    };

    let currentSc = 'almuerzo';
    let paused = false;
    let selectedRail = 'Yape / 360 Pay';
    let timers = [];

    function clearTimers() { timers.forEach(clearTimeout); timers = []; }
    function setStep(n) {
      for (let i = 1; i <= 4; i++) {
        const el = document.getElementById('ms' + i);
        if (el) el.classList.toggle('active', i <= n);
      }
    }

    function runDemo() {
      clearTimers();
      const sc = SCENARIOS[currentSc];
      const feed = document.getElementById('chatFeed');
      feed.innerHTML = '';
      document.getElementById('chatChannelLabel').textContent = sc.channel;
      document.getElementById('mStoreName').textContent = sc.store;
      document.getElementById('mOrderTitle').textContent = 'Buscando disponibilidad en vivo…';
      document.getElementById('mOrderMeta').textContent = 'Consultando herramientas MCP: search_catalog + create_checkout';
      setStep(0);

      const push = (delay, fn) => {
        timers.push(setTimeout(() => { if (!paused) fn(); }, delay));
      };

      push(120, () => {
        const b = document.createElement('div');
        b.className = 'bubble user';
        b.textContent = sc.prompt;
        feed.appendChild(b);
      });

      push(680, () => {
        const t = document.createElement('div');
        t.className = 'dots';
        t.innerHTML = '<span></span><span></span><span></span>';
        feed.appendChild(t);
        setStep(1);
      });

      push(1450, () => {
        feed.querySelectorAll('.dots').forEach((n) => n.remove());
        const b = document.createElement('div');
        b.className = 'bubble agent';
        b.innerHTML =
          '<div style="font-size:11px;font-weight:700;color:var(--royal);margin-bottom:4px">🤖 Hola, soy Rocki, una Inteligencia Artificial (IA) de Kuota.</div>' +
          'Encontré disponibilidad real en <strong>' + sc.store.split(' · ')[0] + '</strong>:' +
          '<div class="quote-card"><strong>' + sc.quoteTitle + '</strong> · <strong style="color:var(--navy)">' + sc.quotePrice + '</strong><div style="font-size:11.5px;color:var(--muted);margin-top:3px">' + sc.quoteSub + '</div></div>' +
          '<div class="rail-row">' +
          '<button type="button" class="rail-btn picked" data-rail="Yape / 360 Pay">Yape</button>' +
          '<button type="button" class="rail-btn" data-rail="Plin / 360 Pay">Plin</button>' +
          '<button type="button" class="rail-btn" data-rail="Banco / 360 Pay">Banco</button>' +
          '<button type="button" class="rail-btn" style="background:var(--royal);color:#FFFEFF;border-color:var(--royal);border-radius:999px;padding:6px 14px" id="btnDemoConfirm">💳 Pagar con 360 Pay →</button>' +
          '</div>';
        feed.appendChild(b);
        document.getElementById('mOrderTitle').textContent = 'Cotización creada · esperando confirmación';

        b.querySelectorAll('[data-rail]').forEach((rb) => {
          rb.addEventListener('click', () => {
            b.querySelectorAll('[data-rail]').forEach((x) => x.classList.remove('picked'));
            rb.classList.add('picked');
            selectedRail = rb.getAttribute('data-rail');
            document.getElementById('ms2Rail').textContent = selectedRail;
          });
        });

        const completeFlow = () => {
          const cf = document.getElementById('btnDemoConfirm');
          if (cf) cf.disabled = true;
          const u = document.createElement('div');
          u.className = 'bubble user';
          u.textContent = 'Sí, confirmar pedido con ' + selectedRail + '.';
          feed.appendChild(u);
          setStep(2);
          document.getElementById('mOrderTitle').textContent = sc.orderTitle;
          document.getElementById('mOrderMeta').textContent = 'Aviso enviado al WhatsApp del dueño: responde "1" para aceptar.';
          push(750, () => {
            setStep(3);
            const c = document.createElement('div');
            c.className = 'bubble confirm';
            c.textContent = 'Comercio aprobó por WhatsApp · Boleta SUNAT emitida · Stock sincronizado';
            feed.appendChild(c);
          });
          push(1350, () => {
            setStep(4);
            document.getElementById('mOrderMeta').textContent = sc.orderMeta;
          });
        };

        const cfBtn = document.getElementById('btnDemoConfirm');
        if (cfBtn) cfBtn.addEventListener('click', completeFlow);
        push(2100, () => { if (cfBtn && !cfBtn.disabled) completeFlow(); });
      });
    }

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('on'));
        btn.classList.add('on');
        currentSc = btn.getAttribute('data-sc');
        paused = false;
        document.getElementById('btnTogglePause').textContent = 'Pausar';
        runDemo();
      });
    });
    document.getElementById('btnReplayDemo').addEventListener('click', () => { paused = false; document.getElementById('btnTogglePause').textContent = 'Pausar'; runDemo(); });
    document.getElementById('btnTogglePause').addEventListener('click', () => {
      paused = !paused;
      document.getElementById('btnTogglePause').textContent = paused ? 'Reanudar' : 'Pausar';
      if (!paused) runDemo();
    });

    const openModal = (id) => document.getElementById(id).classList.add('open');
    const closeModals = () => document.querySelectorAll('.modal-bg').forEach((m) => m.classList.remove('open'));
    ['btnOpenLead', 'btnHeroLead', 'btnFootLead'].forEach((id) => document.getElementById(id).addEventListener('click', () => openModal('leadModal')));
    document.getElementById('btnOpenMcp').addEventListener('click', () => openModal('mcpModal'));
    document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeModals));
    document.querySelectorAll('.modal-bg').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m) closeModals(); }));

    document.querySelectorAll('[data-copy]').forEach((b) => {
      b.addEventListener('click', () => {
        const t = b.getAttribute('data-copy');
        if (t && navigator.clipboard) {
          navigator.clipboard.writeText(t);
          const old = b.textContent;
          b.textContent = 'Copiado';
          setTimeout(() => { b.textContent = old; }, 1600);
        }
      });
    });
    document.getElementById('btnCopyMcpFoot').addEventListener('click', (e) => {
      if (navigator.clipboard) {
        navigator.clipboard.writeText(${mcpUrlJs});
        e.target.textContent = 'URL copiada';
        setTimeout(() => { e.target.textContent = 'Copiar URL MCP'; }, 1600);
      }
    });

    document.getElementById('leadForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('ldSubmit');
      const msg = document.getElementById('ldMsg');
      btn.disabled = true;
      msg.style.display = 'none';
      try {
        const res = await fetch('/api/v1/public/agentic-leads', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            business_name: document.getElementById('ldName').value.trim(),
            vertical: document.getElementById('ldVert').value,
            whatsapp_phone: document.getElementById('ldPhone').value.trim(),
            catalog_channel: document.getElementById('ldChan').value,
            city: document.getElementById('ldCity').value.trim()
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error?.message || 'No pudimos registrar tu solicitud.');
        msg.style.display = 'block';
        msg.style.color = 'var(--emerald-dark)';
        msg.textContent = data.message;
        document.getElementById('leadForm').reset();
      } catch (err) {
        msg.style.display = 'block';
        msg.style.color = '#dc2626';
        msg.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });

    runDemo();
  </script>
</body>
</html>`);
});

// Kuota v5.8 · Sandbox HTML Interactivo embebible (Cliente <-> Comercio) + Comparador KuotaPay (Freemium / Basic / Pro · S/ 0 dic.)
// Permite incrustarse vía <iframe> en kuota.pro o probarse directo en /agentic/sandbox sin iniciar sesión.
agenticLandingRouter.get('/sandbox', (req, res) => {
  const origin = requestOrigin(req);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Sobrescribe X-Frame-Options y CSP frame-ancestors para permitir embed directo en kuota.pro y landings
  res.removeHeader('X-Frame-Options');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; font-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors *"
  );

  res.send(`<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Sandbox Interactivo · Kuota (Cliente ↔ Comercio)</title>
  <link rel="icon" type="image/png" href="/brand/LogoKuota_.png" />
  <link rel="stylesheet" href="/fonts/kuota-fonts.css" />
  <style>
    :root{--bg:#E6EDFD;--card:#FFFEFF;--navy:#0B2545;--royal:#1A3BB0;--ink:#0B2545;--muted:#4A5F7E;--line:#AFC5F6;--soft:#E6EDFD;--ok:#1A3BB0;--ok-soft:#D6E3FC;--ok-ink:#0B2545}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--ink);font-family:'Inter',system-ui,sans-serif;-webkit-font-smoothing:antialiased}
    h1,h2,h3,.num{font-family:'Plus Jakarta Sans','Inter',sans-serif}
    .wrap{max-width:1120px;margin:0 auto;padding:20px 16px 40px}
    .top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:18px}
    .brand{display:flex;align-items:center;gap:10px}
    .brand img{height:24px;width:auto}
    .badge{font-size:11px;font-weight:800;padding:4px 10px;border-radius:999px;background:var(--ok-soft);color:var(--ok-ink);border:1px solid #a7f3d0}
    .title{margin:0 0 6px;font-size:clamp(22px,3.2vw,30px);font-weight:800;letter-spacing:-.02em}
    .sub{margin:0;font-size:13.5px;color:var(--muted)}
    .controls{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0}
    .chip{border:1px solid var(--line);background:#fff;color:var(--ink);font:700 12px/1 'Inter',sans-serif;padding:8px 13px;border-radius:999px;cursor:pointer;transition:.15s}
    .chip.on{background:var(--navy);color:#fff;border-color:var(--navy)}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start}
    @media(max-width:860px){.grid{grid-template-columns:1fr}}
    .panel{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:18px;box-shadow:0 8px 28px rgba(11,37,69,.05)}
    .panel-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:14px;padding-bottom:10px;border-bottom:1px solid var(--line)}
    .panel-tag{font-size:11px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:var(--royal)}
    .prod-list{display:grid;gap:8px;margin-bottom:14px}
    .prod{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid var(--line);border-radius:14px;background:var(--bg)}
    .prod strong{display:block;font-size:13px}
    .prod small{color:var(--muted);font-size:11.5px}
    .prod button{border:0;background:var(--navy);color:#fff;font:700 11.5px/1 'Inter',sans-serif;padding:8px 12px;border-radius:10px;cursor:pointer}
    .prod button.added{background:var(--ok)}
    .pay-row{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:14px}
    .pay-opt{border:1.5px solid var(--line);border-radius:12px;padding:10px;background:#fff;cursor:pointer;text-align:left}
    .pay-opt.on{border-color:var(--royal);background:var(--soft)}
    .pay-opt strong{display:block;font-size:12.5px}
    .pay-opt span{font-size:11px;color:var(--muted)}
    .cta{width:100%;border:0;border-radius:14px;padding:13px 16px;background:linear-gradient(135deg,var(--navy),var(--royal));color:#fff;font:800 13.5px/1 'Plus Jakarta Sans',sans-serif;cursor:pointer;box-shadow:0 8px 20px rgba(0,36,139,.22)}
    .cta:disabled{opacity:.5;cursor:not-allowed}
    .chat{margin-top:12px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:14px;padding:12px;font-size:12px;line-height:1.5;min-height:76px}
    .hero-kpi{background:linear-gradient(135deg,#00248b,#1a3bb0);color:#fff;border-radius:16px;padding:16px;margin-bottom:12px}
    .hero-kpi small{opacity:.82;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
    .hero-kpi .big{font-size:28px;font-weight:800;margin:4px 0 8px}
    .kpi-sub{display:flex;gap:14px;font-size:11.5px;opacity:.92;flex-wrap:wrap}
    .feed{display:grid;gap:8px;min-height:140px}
    .ev{border:1px solid var(--line);border-radius:12px;padding:10px 12px;background:var(--bg);font-size:12px;display:flex;justify-content:space-between;align-items:center;gap:10px;animation:pop .24s ease}
    .ev.ok{border-color:#a7f3d0;background:var(--ok-soft)}
    .pill-code{font:800 11px/1 ui-monospace,monospace;padding:4px 8px;border-radius:8px;background:#047857;color:#fff}
    @keyframes pop{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
    .pricing{margin-top:22px;background:#fff;border:1px solid var(--line);border-radius:20px;padding:18px}
    .pricing-head{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px}
    .plans{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
    @media(max-width:760px){.plans{grid-template-columns:1fr}}
    .plan{border:1.5px solid var(--line);border-radius:16px;padding:14px;background:var(--bg)}
    .plan.feat{border-color:var(--royal);background:var(--soft)}
    .plan h3{margin:0 0 4px;font-size:15px}
    .plan .price{font-size:22px;font-weight:800;color:var(--navy);margin:6px 0}
    .plan .price s{font-size:13px;color:var(--muted);font-weight:600;margin-right:6px}
    .plan p{margin:0 0 8px;font-size:11.5px;color:var(--muted)}
    .plan ul{margin:0;padding-left:16px;font-size:12px;line-height:1.55;color:var(--ink)}
    .calc{margin-top:14px;padding:12px 14px;border-radius:14px;background:var(--ok-soft);border:1px solid #a7f3d0;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;font-size:12.5px}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <div class="brand">
        <img src="/brand/KuotaLogotipo.png" alt="Kuota" />
        <span class="badge">Sandbox Interactivo · Sin registro</span>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <a class="chip" href="/studio" target="_top" style="text-decoration:none">Abrir Kuota Studio ↗</a>
        <a class="chip on" href="/agentic" target="_top" style="text-decoration:none">Volver a Agentic</a>
      </div>
    </div>
    <h1 class="title">Prueba el flujo completo: Cliente ↔ Comercio en 30 segundos</h1>
    <p class="sub">Elige un rubro, simula una compra real por WhatsApp o Tienda Web y mira cómo Kuota valida el pago, concilia al instante y emite la boleta electrónica SUNAT.</p>

    <div class="controls" id="rubroBar">
      <button type="button" class="chip on" data-rubro="moda">Tienda de Moda</button>
      <button type="button" class="chip" data-rubro="bodega">Bodega / Minimarket</button>
      <button type="button" class="chip" data-rubro="restaurante">Restaurante</button>
    </div>

    <div class="grid">
      <!-- LADO CLIENTE -->
      <section class="panel" aria-label="Vista del cliente">
        <div class="panel-head">
          <div>
            <div class="panel-tag">1 · Vista del Cliente</div>
            <strong id="storeName" style="font-size:15px">Moda Lima Studio</strong>
          </div>
          <span class="badge" style="background:var(--soft);color:var(--navy);border-color:var(--line)" id="channelBadge">WhatsApp IA + Web</span>
        </div>
        <div class="prod-list" id="prodList"></div>
        <div class="pay-row">
          <button type="button" class="pay-opt on" data-pay="YAPE"><strong>Yape / Plin</strong><span>Validación automática en tiempo real</span></button>
          <button type="button" class="pay-opt" data-pay="PAY360"><strong>Tarjeta / 360 Pay</strong><span>1 % + IGV · Sin custodia</span></button>
        </div>
        <button type="button" class="cta" id="btnSimPay">Simular compra real →</button>
        <div class="chat" id="clientLog">Selecciona uno o más productos y presiona <strong>Simular compra real</strong> para ver el flujo completo.</div>
      </section>

      <!-- LADO COMERCIO -->
      <section class="panel" aria-label="Vista del comercio en Kuota">
        <div class="panel-head">
          <div>
            <div class="panel-tag">2 · Vista del Comercio (App + Studio)</div>
            <strong style="font-size:15px">Panel en Tiempo Real</strong>
          </div>
          <span class="badge" id="liveState">En vivo · 0 ventas</span>
        </div>
        <div class="hero-kpi">
          <small>Ventas validadas hoy</small>
          <div class="big num" id="kpiTotal">S/ 0.00</div>
          <div class="kpi-sub">
            <span>Comisión Kuota: <strong id="kpiFee">S/ 0.00</strong></span>
            <span>Ahorro vs POS 3.45%: <strong id="kpiSave">S/ 0.00</strong></span>
          </div>
        </div>
        <div class="feed" id="merchantFeed">
          <div class="ev"><span>Esperando el primer cobro simulado del cliente…</span><small style="color:var(--muted)">En vivo listo</small></div>
        </div>
      </section>
    </div>

    <section class="pricing" aria-label="Planes KuotaPay">
      <div class="pricing-head">
        <div>
          <h2 style="margin:0;font-size:18px">Planes KuotaPay · Transparencia total</h2>
          <p class="sub">Comisión 1 % + IGV por cobro con tarjeta (mín. S/ 4.50 + IGV). Liquidación directa en 48 h hábiles.</p>
        </div>
        <span class="badge">Promo Early Adopter: S/ 0 suscripción en diciembre</span>
      </div>
      <div class="plans">
        <article class="plan">
          <h3>Freemium</h3>
          <div class="price num">S/ 0 <small style="font-size:12px;color:var(--muted)">/mes</small></div>
          <p>Para testear y negocios formales micro con cobros altos ocasionales.</p>
          <ul>
            <li>Hasta 3 ventas por día</li>
            <li>Facturación automática (boleta SUNAT)</li>
            <li>1 usuario</li>
          </ul>
        </article>
        <article class="plan feat">
          <h3>Basic</h3>
          <div class="price num"><s>S/ 79</s> S/ 0 <small style="font-size:12px;color:var(--ok-ink)">dic. Early Adopter</small></div>
          <p>Pequeños negocios que aceptan tarjetas con frecuencia mediana.</p>
          <ul>
            <li>1 usuario · Hasta S/ 5,000 por transacción</li>
            <li>Liquidación en 48 horas hábiles</li>
            <li>Validación de Yapes y Plin en el mismo lugar</li>
          </ul>
        </article>
        <article class="plan">
          <h3>Pro</h3>
          <div class="price num"><s>S/ 129</s> S/ 0 <small style="font-size:12px;color:var(--ok-ink)">dic. Early Adopter</small></div>
          <p>Negocios con montos altos, cobros frecuentes o varias sedes.</p>
          <ul>
            <li>Sin límite de monto por transacción (&gt; S/ 5,000)</li>
            <li>Cobranza masiva con recordatorios automáticos</li>
            <li>Hasta 5 usuarios y QRs únicos por sede/caja</li>
          </ul>
        </article>
      </div>
      <div class="calc">
        <label style="display:flex;align-items:center;gap:10px;font-weight:700">
          Ventas mensuales con tarjeta: <strong id="calcVolLbl" class="num">S/ 15,000</strong>
          <input id="calcVol" type="range" min="2000" max="100000" step="1000" value="15000" />
        </label>
        <span>Ahorro estimado al mes frente a un POS tradicional (3.45%): <strong id="calcSave" class="num" style="color:var(--ok-ink);font-size:15px">S/ 340.50</strong></span>
      </div>
    </section>
  </div>

  <script>
    const CATALOG = {
      moda: { name: 'Moda Lima Studio', items: [
        { id: 'm1', name: 'Casaca Bomber Lima (Talla M)', price: 89, stock: 6 },
        { id: 'm2', name: 'Polo Pima Peruano Negro', price: 49, stock: 14 },
        { id: 'm3', name: 'Zapatillas Urbanas Blancas', price: 159, stock: 4 }
      ]},
      bodega: { name: 'Minimarket Don Pepe', items: [
        { id: 'b1', name: 'Pack Desayuno Familiar', price: 34, stock: 18 },
        { id: 'b2', name: 'Aceite + Arroz 5 kg + Menestra', price: 52, stock: 12 },
        { id: 'b3', name: 'Caja Bebidas 12 und.', price: 42, stock: 9 }
      ]},
      restaurante: { name: 'Brasa & Sazón Perú', items: [
        { id: 'r1', name: 'Combo Pollo a la Brasa + Papas', price: 68, stock: 20 },
        { id: 'r2', name: 'Lomo Saltado Clásico', price: 38, stock: 15 },
        { id: 'r3', name: 'Ceviche Mixto + Chicha 1L', price: 54, stock: 11 }
      ]}
    };
    let rubro = 'moda', payMethod = 'YAPE', cart = new Set(['m1']), totalPaid = 0, totalFee = 0, salesCount = 0, boletaNum = 141;
    const fmt = (n) => 'S/ ' + Number(n).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    function renderCatalog() {
      const cfg = CATALOG[rubro];
      document.getElementById('storeName').textContent = cfg.name;
      document.getElementById('prodList').innerHTML = cfg.items.map(it => {
        const on = cart.has(it.id);
        return '<div class="prod"><div><strong>' + it.name + '</strong><small>' + fmt(it.price) + ' · Stock real: ' + it.stock + '</small></div>' +
          '<button type="button" class="' + (on ? 'added' : '') + '" data-add="' + it.id + '">' + (on ? 'En carrito ✓' : 'Agregar') + '</button></div>';
      }).join('');
      document.querySelectorAll('[data-add]').forEach(b => b.addEventListener('click', () => {
        const id = b.getAttribute('data-add');
        if (cart.has(id)) cart.delete(id); else cart.add(id);
        renderCatalog();
      }));
    }

    document.querySelectorAll('[data-rubro]').forEach(b => b.addEventListener('click', () => {
      document.querySelectorAll('[data-rubro]').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      rubro = b.getAttribute('data-rubro');
      cart = new Set([CATALOG[rubro].items[0].id]);
      renderCatalog();
    }));

    document.querySelectorAll('[data-pay]').forEach(b => b.addEventListener('click', () => {
      document.querySelectorAll('[data-pay]').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      payMethod = b.getAttribute('data-pay');
    }));

    document.getElementById('btnSimPay').addEventListener('click', () => {
      const cfg = CATALOG[rubro];
      const selected = cfg.items.filter(i => cart.has(i.id));
      if (!selected.length) {
        document.getElementById('clientLog').innerHTML = '<strong>Selecciona al menos un producto</strong> arriba para simular el cobro.';
        return;
      }
      const amount = selected.reduce((a, b) => a + b.price, 0);
      const code = String(Math.floor(100 + Math.random() * 899));
      const fee = payMethod === 'PAY360' ? Math.max(amount * 0.01, 4.5) * 1.18 : 0;
      selected.forEach(i => { if (i.stock > 0) i.stock--; });
      salesCount++; boletaNum++; totalPaid += amount; totalFee += fee;
      const boleta = 'B001-000' + boletaNum;
      const labels = selected.map(i => i.name).join(' + ');
      document.getElementById('clientLog').innerHTML =
        '<strong>Cliente:</strong> "Quiero ' + labels + '" → <strong>Pago ' + (payMethod === 'YAPE' ? 'Yape/Plin' : '360 Pay') + ' por ' + fmt(amount) + '</strong>.<br/>' +
        '<strong>Agente Kuota:</strong> "¡Pago confirmado al instante! Aquí tienes tu boleta electrónica <code>' + boleta + '</code>."';
      document.getElementById('kpiTotal').textContent = fmt(totalPaid);
      document.getElementById('kpiFee').textContent = fmt(totalFee);
      document.getElementById('kpiSave').textContent = fmt(Math.max(0, totalPaid * 0.0345 - totalFee));
      document.getElementById('liveState').textContent = 'En vivo · ' + salesCount + (salesCount === 1 ? ' venta' : ' ventas');
      const feed = document.getElementById('merchantFeed');
      if (salesCount === 1) feed.innerHTML = '';
      const row = document.createElement('div');
      row.className = 'ev ok';
      row.innerHTML = '<div><strong>' + (payMethod === 'YAPE' ? 'Yape/Plin validado al instante' : '360 Pay · liquidación 48h') + ' · ' + fmt(amount) + '</strong><br/>' +
        '<small style="color:var(--ok-ink)">' + labels + ' · Boleta ' + boleta + ' emitida · Stock actualizado</small></div>' +
        '<span class="pill-code">COD ' + code + '</span>';
      feed.prepend(row);
      renderCatalog();
    });

    const volInp = document.getElementById('calcVol');
    const updateCalc = () => {
      const v = Number(volInp.value || 15000);
      document.getElementById('calcVolLbl').textContent = 'S/ ' + v.toLocaleString('es-PE');
      const posCost = v * 0.0345;
      const kuotaCost = v * 0.0118;
      document.getElementById('calcSave').textContent = fmt(Math.max(0, posCost - kuotaCost));
    };
    volInp.addEventListener('input', updateCalc);
    updateCalc();
    renderCatalog();
  </script>
</body>
</html>`);
});
