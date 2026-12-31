// Página HTML de cobro para clientes: se abre al escanear el QR o el link
// de pago. No requiere sesión. CSP más permisiva que la API (renderiza HTML).
// Nota: el script va dentro de una plantilla de TypeScript; no usar comillas invertidas,
// "${" ni barras invertidas dentro de él.
import { Router } from 'express';
import { db } from '../db/database.js';
import { isSandboxBlocked, isSandboxEnabled } from '../security/config.js';
import { getMerchant } from '../security/auth.js';
import { getLinkByToken, linkSignatureValid, merchantPublicIdentity, tokenFromPublicCode } from '../security/links.js';
import { formatSoles } from '../security/time.js';
import { requestOrigin } from './store.routes.js';

export const payPageRouter = Router();

interface PayOgMeta {
  title: string;
  description: string;
  url: string;
  imageUrl: string;
}

function escMeta(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function payHtml(sandbox: boolean, og?: PayOgMeta): string {
  const title = og?.title || 'Pagar con Kuota';
  const desc = og?.description || 'Paga de forma rápida y segura con Yape, Plin o tarjeta a través de Kuota.';
  const ogTags = og
    ? `
<meta name="description" content="${escMeta(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Kuota">
<meta property="og:locale" content="es_PE">
<meta property="og:title" content="${escMeta(title)}">
<meta property="og:description" content="${escMeta(desc)}">
<meta property="og:url" content="${escMeta(og.url)}">
<meta property="og:image" content="${escMeta(og.imageUrl)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escMeta(title)}">
<meta name="twitter:description" content="${escMeta(desc)}">
<meta name="twitter:image" content="${escMeta(og.imageUrl)}">`
    : '';
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#E6EDFD">${ogTags}
<link rel="icon" type="image/png" href="/brand/LogoKuota_.png">
<link rel="icon" type="image/svg+xml" href="/kuota-icon.svg">
<link rel="apple-touch-icon" href="/brand/LogoKuota_.png">
<link rel="stylesheet" href="/fonts/kuota-fonts.css">
<title>${escMeta(title)}</title>
<style>
:root{--brand:#1A3BB0;--brand2:#1A3BB0;--ink:#0B2545;--mut:#4A5F7E;--line:#AFC5F6;--bg:#E6EDFD;--surface:#FFFEFF;--soft:#D6E3FC;--ok:#1A3BB0;--err:#d92d20}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html,body{min-height:100%}
body{font-family:'Inter',system-ui,-apple-system,sans-serif;color:var(--ink);background:var(--bg);display:flex;justify-content:center;padding:max(18px,env(safe-area-inset-top)) 16px max(24px,env(safe-area-inset-bottom));-webkit-font-smoothing:antialiased}
h1,h2,.brand,.m-name,.amount,.pay,.method .t b{font-family:'Plus Jakarta Sans','Inter',system-ui,sans-serif}
.wrap{width:100%;max-width:420px;display:flex;flex-direction:column;gap:14px}
.topbar{display:flex;align-items:center;justify-content:space-between;padding:4px 4px 0}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:19px;color:var(--ink);letter-spacing:-.02em}
.brand img{height:28px;width:auto;display:block;object-fit:contain}
.secure{display:flex;align-items:center;gap:5px;font-size:11.5px;font-weight:600;color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:5px 11px}
.secure svg{width:13px;height:13px;color:var(--brand)}
.card{background:var(--surface);border:1px solid rgba(175,197,246,.65);border-radius:28px;box-shadow:0 8px 24px rgba(11,37,69,.08);overflow:hidden}
.hero{background:var(--brand);color:#FFFEFF;padding:24px 22px 26px;position:relative}
.hero:after{content:"";position:absolute;right:-40px;top:-40px;width:140px;height:140px;border-radius:50%;background:rgba(255,254,255,.07)}
.merchant{display:flex;align-items:center;gap:12px;position:relative;z-index:1}
.avatar{width:46px;height:46px;border-radius:999px;background:rgba(255,254,255,.16);border:1px solid rgba(255,254,255,.28);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;overflow:hidden}.avatar img{width:100%;height:100%;object-fit:cover;display:block}
.m-name{font-size:16px;font-weight:700;line-height:1.2;display:flex;align-items:center;gap:6px}
.m-sub{font-size:12px;color:#AFC5F6;margin-top:2px}
.vbadge{display:inline-flex;align-items:center;gap:3px;font-size:10.5px;font-weight:600;background:rgba(255,254,255,.16);border-radius:999px;padding:2px 8px}
.vbadge svg{width:11px;height:11px}
.amount-label{font-size:12.5px;color:#AFC5F6;margin-top:20px;position:relative;z-index:1}
.amount{font-size:44px;font-weight:700;letter-spacing:-.03em;line-height:1.08;margin-top:4px;position:relative;z-index:1;font-variant-numeric:tabular-nums}
.amount small{font-size:22px;font-weight:600;opacity:.9;margin-right:4px;letter-spacing:0}
.concept{display:inline-block;margin-top:12px;font-size:12.5px;background:rgba(255,254,255,.14);border-radius:999px;padding:6px 13px;position:relative;z-index:1;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.body{padding:20px 20px 22px}
.sec-label{font-size:12.5px;font-weight:600;color:var(--mut);margin-bottom:10px}
.methods{display:grid;grid-template-columns:1fr;gap:10px}
.method{display:flex;align-items:center;gap:13px;width:100%;text-align:left;background:var(--surface);border:1.5px solid rgba(175,197,246,.75);border-radius:20px;padding:13px 14px;cursor:pointer;font:inherit;color:var(--ink);transition:border-color .15s,background .15s,transform .05s}
.method:active{transform:scale(.99)}
.method .ico{width:42px;height:42px;border-radius:999px;display:flex;align-items:center;justify-content:center;flex:none}
.method .ico svg{width:22px;height:22px}
.method .t{flex:1}
.method .t b{display:block;font-size:15px;font-weight:600}
.method .t span{font-size:12px;color:var(--mut)}
.radio{width:22px;height:22px;border-radius:50%;border:2px solid var(--line);flex:none;display:flex;align-items:center;justify-content:center;transition:.15s}
.radio:after{content:"";width:10px;height:10px;border-radius:50%;background:var(--surface);transform:scale(0);transition:.15s}
.method.sel{border-color:var(--brand);background:#F4F7FE}
.method.sel .radio{border-color:var(--brand);background:var(--brand)}
.method.sel .radio:after{transform:scale(1)}
.pay{width:100%;margin-top:18px;border:0;border-radius:999px;padding:16px;font-size:16px;font-weight:600;color:#FFFEFF;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:9px;background:var(--brand);box-shadow:0 8px 20px rgba(26,59,176,.22);transition:transform .08s,background .15s,opacity .15s}
.pay:hover{background:var(--ink)}
.pay:active{transform:scale(.985)}
.pay:disabled{opacity:.7;cursor:progress;box-shadow:none}
.pay svg{width:18px;height:18px}
.spin{width:20px;height:20px;border:3px solid rgba(255,254,255,.35);border-top-color:#FFFEFF;border-radius:50%;animation:spin .7s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.meta{display:flex;justify-content:space-between;gap:8px;margin-top:14px;font-size:11.5px;color:var(--mut)}
.err{margin-top:12px;background:#fef3f2;border:1px solid #fecdca;color:#b42318;border-radius:16px;padding:10px 12px;font-size:13px;display:none}
.foot{text-align:center;font-size:11.5px;color:var(--mut);line-height:1.55;padding:0 10px}
.foot b{color:var(--ink)}
.center{padding:34px 24px 30px;text-align:center}
.bigico{width:72px;height:72px;border-radius:50%;margin:0 auto 16px;display:flex;align-items:center;justify-content:center}
.bigico svg{width:34px;height:34px}
.bigico.ok{background:var(--bg);color:var(--brand);animation:pop .45s cubic-bezier(.2,1.4,.4,1)}
.bigico.bad{background:#fef3f2;color:var(--err)}
.bigico.wait{background:var(--soft);color:var(--ink)}
@keyframes pop{0%{transform:scale(.4);opacity:0}100%{transform:scale(1);opacity:1}}
.center h2{font-size:21px;font-weight:700;margin-bottom:6px;letter-spacing:-.02em}
.center p{font-size:14px;color:var(--mut);line-height:1.55}
.receipt{margin-top:20px;border:1px solid var(--line);border-radius:20px;padding:6px 16px;text-align:left;background:#F4F7FE}
.receipt div{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid rgba(175,197,246,.5);font-size:13.5px}
.receipt div:last-child{border:0}
.receipt span{color:var(--mut)}
.receipt b{font-weight:700;text-align:right;word-break:break-word}
.sim{display:flex;gap:8px;align-items:flex-start;background:#fff4dc;border:1px solid #f1d08a;color:#6b4200;border-radius:14px;padding:10px 12px;font-size:12.5px;line-height:1.45}
.sim b{color:#4d2f00}
.code{margin-top:16px;border:1px dashed #c5cfe8;border-radius:14px;padding:12px 14px;background:#fafbff}
.code .lbl{font-size:11.5px;font-weight:700;color:var(--mut);text-transform:uppercase;letter-spacing:.5px}
.code .row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:6px}
.code .val{font:700 15px Consolas,monospace;word-break:break-all;color:var(--ink)}
.copy{flex:none;border:1.5px solid var(--brand2);background:#fff;color:var(--brand2);border-radius:10px;padding:7px 12px;font:inherit;font-size:13px;font-weight:700;cursor:pointer}
.copy.done{background:var(--ok);border-color:var(--ok);color:#fff}
.steps{margin-top:16px;padding:0;list-style:none;counter-reset:s}
.steps li{counter-increment:s;display:flex;gap:10px;align-items:flex-start;font-size:13.5px;color:#24324f;padding:5px 0}
.steps li:before{content:counter(s);flex:none;width:22px;height:22px;border-radius:50%;background:#e8edff;color:var(--brand);font-weight:800;font-size:12px;display:flex;align-items:center;justify-content:center}
.live{display:flex;align-items:center;gap:7px;justify-content:center;margin-top:12px;font-size:12px;color:var(--mut)}
.live i{width:8px;height:8px;border-radius:50%;background:#f5a524;animation:pulse 1.4s infinite}
@keyframes pulse{50%{opacity:.35}}
.skel{padding:22px}
.sk{border-radius:12px;background:linear-gradient(90deg,#eef2ff 25%,#f8faff 50%,#eef2ff 75%);background-size:200% 100%;animation:sh 1.2s infinite}
@keyframes sh{to{background-position:-200% 0}}
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div class="brand"><img src="/brand/KuotaLogotipo.png" alt="Kuota"></div>
    <div class="secure"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>Pago seguro</div>
  </div>
  ${sandbox ? '<div class="sim" data-simulated-banner="true" role="status"><span>🧪</span><span><b>Pago simulado (modo prueba).</b> Este pago no mueve dinero real: el banco aún no está conectado.</span></div>' : ''}
  <div class="card" id="card">
    <div class="skel">
      <div class="sk" style="height:56px;margin-bottom:18px"></div>
      <div class="sk" style="height:84px;margin-bottom:18px"></div>
      <div class="sk" style="height:58px;margin-bottom:10px"></div>
      <div class="sk" style="height:58px"></div>
    </div>
  </div>
  <div class="foot">Tu pago se procesa de forma cifrada. <b>Kuota</b> nunca te pedirá tu clave ni tu PIN.</div>
</div>
<script>
(function(){
var code=location.pathname.split("/").filter(Boolean).pop();
var method="YAPE";
var SANDBOX=${sandbox ? "true" : "false"};
var poll=null;
var link=null;
var ICONS={
  YAPE:'<svg viewBox="0 0 24 24" fill="none" stroke="#7a1fd1" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>',
  PLIN:'<svg viewBox="0 0 24 24" fill="none" stroke="#0a9ac9" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>',
  CARD:'<svg viewBox="0 0 24 24" fill="none" stroke="#1a3bb0" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19M6.5 15h4"/></svg>'
};
var BG={YAPE:"#f3e8ff",PLIN:"#e0f6fd",CARD:"#e8edff"};
var LABEL={YAPE:["Yape","Paga con tu celular"],PLIN:["Plin","Paga con tu banco"],CARD:["Tarjeta","Débito o crédito"]};
var CHECK='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
var CROSS='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
var CLOCK='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
var LOCK='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
var SHIELD='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;")}
function money(c){return (c/100).toLocaleString("es-PE",{minimumFractionDigits:2,maximumFractionDigits:2})}
function lima(iso,opts){return new Date(iso).toLocaleString("es-PE",Object.assign({timeZone:"America/Lima"},opts))}
function initials(n){var p=String(n||"K").trim().split(" ");return ((p[0]||"K").charAt(0)+(p[1]?p[1].charAt(0):"")).toUpperCase()}
function card(html){document.getElementById("card").innerHTML=html}

function showState(kind,title,msg){
  var ico=kind==="ok"?CHECK:kind==="wait"?CLOCK:CROSS;
  card('<div class="center"><div class="bigico '+kind+'">'+ico+'</div><h2>'+title+'</h2><p>'+msg+'</p></div>');
}

function showPaid(l,paymentId){
  stopPolling();
  var rows='<div><span>Comercio</span><b>'+esc((l.merchant&&l.merchant.name)||"Comercio Kuota")+'</b></div>'+
    '<div><span>Monto pagado</span><b>S/ '+money(l.amount_cents)+'</b></div>'+
    (l.concept?'<div><span>Concepto</span><b>'+esc(l.concept)+'</b></div>':"")+
    '<div><span>Fecha</span><b>'+lima(new Date().toISOString(),{day:"numeric",month:"long",year:"numeric",hour:"numeric",minute:"2-digit"})+'</b></div>'+
    (paymentId?'<div><span>Operación</span><b>'+esc(String(paymentId).slice(-10).toUpperCase())+'</b></div>':"");
  card('<div class="center"><div class="bigico ok">'+CHECK+'</div><h2>¡Pago completado!</h2><p>Tu pago fue recibido. El comercio ya fue notificado.</p><div class="receipt">'+rows+'</div>'+(SANDBOX?'<p style="margin-top:14px;font-size:12.5px;color:#8a5300"><b>Pago simulado:</b> no se movió dinero real.</p>':'')+'<p style="margin-top:16px;font-size:12.5px">Ya puedes cerrar esta página.</p></div>');
}

function methodHtml(m){
  var l=LABEL[m];
  return '<button type="button" class="method'+(m===method?" sel":"")+'" data-m="'+m+'"><span class="ico" style="background:'+BG[m]+'">'+ICONS[m]+'</span><span class="t"><b>'+l[0]+'</b><span>'+l[1]+'</span></span><span class="radio"></span></button>';
}

function showReady(l){
  link=l;
  var mer=l.merchant||{};
  var name=mer.name||"Comercio Kuota";
  var verified=mer.verification==="VERIFIED";
  var sub=[mer.city,mer.ruc_masked?("RUC "+mer.ruc_masked):null].filter(Boolean).join(" · ")||"Comercio afiliado a Kuota";
  var html='<div class="hero">'+
    '<div class="merchant"><div class="avatar">'+(String(mer.avatar_url||"").indexOf("/api/v1/public/avatar/")===0?'<img alt="" src="'+esc(mer.avatar_url)+'">':esc(initials(name)))+'</div><div><div class="m-name">'+esc(name)+(verified?' <span class="vbadge">'+SHIELD+'Verificado</span>':"")+'</div><div class="m-sub">'+esc(sub)+'</div></div></div>'+
    '<div class="amount-label">Total a pagar</div>'+
    '<div class="amount"><small>S/</small>'+money(l.amount_cents)+'</div>'+
    (l.concept?'<div class="concept">'+esc(l.concept)+'</div>':"")+
    '</div>'+
    '<div class="body">'+
    (SANDBOX
      ? '<div class="sec-label">Elige cómo pagar (simulador)</div>'+
        '<div class="methods" id="methods">'+methodHtml("YAPE")+methodHtml("PLIN")+methodHtml("CARD")+'</div>'+
        '<div class="err" id="err"></div>'+
        '<button type="button" class="pay" id="pay-btn">'+LOCK+'<span id="pay-txt">Pagar S/ '+money(l.amount_cents)+' (simulado)</span></button>'
      : '<div class="sec-label">Paga desde tu banco o billetera</div>')+
    '<div class="meta"><span id="exp-timer">Válido hasta '+lima(l.expires_at,{day:"numeric",month:"short",hour:"numeric",minute:"2-digit"})+'</span><span>Pago único</span></div>'+
    (l.payment_code
      ? '<div class="code"><div class="lbl">Código de pago 360pay</div><div class="row"><span class="val" id="code-val">'+esc(l.payment_code)+'</span><button type="button" class="copy" id="copy-btn">Copiar</button></div></div>'+
        '<ol class="steps"><li>Abre <b>Yape</b> (<i>Yapear Servicios</i>), <b>Plin</b> o tu app bancaria (BCP, BBVA, Interbank, Scotiabank).</li><li>Busca la empresa <b>360pay</b>.</li><li>Pega el código de arriba y confirma. Esta pantalla se actualiza sola al instante.</li></ol>'
      : (SANDBOX
          ? '<ol class="steps"><li>Elige cómo quieres probar el pago (Yape, Plin o Tarjeta).</li><li>Pulsa <b>Pagar</b> arriba para confirmar el cobro en modo simulado.</li><li>Recibirás tu constancia digital al instante.</li></ol>'
          : '<div class="err" style="display:block">Este cobro aún está generando su código bancario 360pay. Pide al comercio un nuevo enlace.</div>'))+
    '<div class="live"><i></i>Esperando confirmación del pago…</div>'+
    '</div>';
  card(html);
  var list=document.querySelectorAll(".method");
  Array.prototype.forEach.call(list,function(b){
    b.addEventListener("click",function(){
      method=b.getAttribute("data-m");
      Array.prototype.forEach.call(list,function(x){x.className="method"+(x.getAttribute("data-m")===method?" sel":"")});
    });
  });
  var payBtn=document.getElementById("pay-btn");
  if(payBtn&&SANDBOX)payBtn.addEventListener("click",doPay);
  var cb=document.getElementById("copy-btn");
  if(cb)cb.addEventListener("click",function(){copyText(document.getElementById("code-val").textContent,cb)});
  startPolling();
}

function copyText(text,btn){
  function done(){btn.textContent="¡Copiado!";btn.className="copy done";setTimeout(function(){btn.textContent="Copiar";btn.className="copy"},1800)}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(done,function(){fallback()});return}
  fallback();
  function fallback(){var t=document.createElement("textarea");t.value=text;t.style.position="fixed";t.style.opacity="0";document.body.appendChild(t);t.select();try{document.execCommand("copy")}catch(e){}document.body.removeChild(t);done()}
}

function stopPolling(){if(poll){clearInterval(poll);poll=null}}
function startPolling(){
  stopPolling();
  poll=setInterval(function(){
    fetch("/api/v1/payment-links/public/"+encodeURIComponent(code)).then(function(r){
      if(r.status===409){stopPolling();showPaid(link,null);return}
      if(r.status===404||r.status===410){stopPolling();showState("wait","Link no disponible","Este link venció o fue cancelado. Pide al comercio que genere uno nuevo.")}
    }).catch(function(){})
  },5000);
}

function setBusy(on){
  var b=document.getElementById("pay-btn");
  if(!b||!link)return;
  b.disabled=on;
  b.innerHTML=on?'<span class="spin"></span><span>Procesando pago…</span>':LOCK+'<span id="pay-txt">Pagar S/ '+money(link.amount_cents)+(SANDBOX?' (simulado)':'')+'</span>';
}
function showErr(msg){
  var e=document.getElementById("err");
  if(!e)return;
  e.textContent=msg;e.style.display="block";
}

function doPay(){
  if(!link||!SANDBOX)return;
  var e=document.getElementById("err");if(e)e.style.display="none";
  setBusy(true);
  fetch("/api/v1/sandbox/360pay/pay",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:code,method:method})})
  .then(function(r){return r.json().then(function(d){return {ok:r.ok,status:r.status,data:d}})})
  .then(function(res){
    var d=res.data||{};
    var st=d.webhook&&d.webhook.status;
    if(!res.ok||d.error||(st!=="PROCESSED"&&st!=="DUPLICATE")){
      var c=d.error&&d.error.code;
      if(c==="LINK_ALREADY_PAID"){showPaid(link,null);return;}
      setBusy(false);
      showErr(c==="NOT_FOUND"||res.status===503?"El pago en línea no está disponible en este momento.":((d.error&&d.error.message)||"No se pudo confirmar el pago con la pasarela. Inténtalo de nuevo."));
      return;
    }
    showPaid(link,d.webhook&&d.webhook.payment_id);
  })
  .catch(function(){setBusy(false);showErr("Error de red. Revisa tu conexión e inténtalo de nuevo.")});
}

fetch("/api/v1/payment-links/public/"+encodeURIComponent(code))
  .then(function(r){
    if(r.status===404)throw {code:"LINK_NOT_FOUND"};
    return r.json();
  })
  .then(function(d){
    if(d.error){
      var c=d.error.code||"";
      if(c==="LINK_ALREADY_PAID")showState("ok","Este cobro ya fue pagado","No necesitas hacer nada más. Si crees que es un error, contacta al comercio.");
      else showState("wait","Link no disponible","Este link venció o fue cancelado. Pide al comercio que genere uno nuevo.");
      return;
    }
    showReady(d);
  })
  .catch(function(e){
    if(e&&e.code==="LINK_NOT_FOUND")showState("bad","Link no encontrado","Revisa que el enlace o el QR esté completo. Si el problema sigue, pide un link nuevo al comercio.");
    else showState("bad","No pudimos cargar el cobro","Revisa tu conexión e inténtalo de nuevo en unos minutos.");
  });
})();
</script>
</body>
</html>`;
}

async function resolvePayOgData(code: string) {
  try {
    const token = tokenFromPublicCode(code);
    if (!token) return null;
    const found = await getLinkByToken(token);
    if (!found || !linkSignatureValid(found)) return null;
    const merchant = await getMerchant(found.merchant_id);
    const identity = merchant ? merchantPublicIdentity(merchant) : null;
    return {
      merchantName: identity?.name || 'Comercio verificado',
      amountText: formatSoles(found.amount_cents),
      concept: String(found.concept || 'Cobro verificado').slice(0, 80)
    };
  } catch {
    return null;
  }
}

async function resolveOrderOgData(orderId: string) {
  try {
    if (!/^ord_[A-Za-z0-9_-]{4,40}$/.test(orderId)) return null;
    const row = (await db
      .prepare(
        `SELECT o.id, o.total_cents, o.items_json, ms.title AS store_name, mp.business_name
         FROM store_orders o
         LEFT JOIN merchant_stores ms ON ms.merchant_id = o.merchant_id
         LEFT JOIN merchant_profiles mp ON mp.id = o.merchant_id
         WHERE o.id = ? LIMIT 1`
      )
      .get(orderId)) as Record<string, any> | undefined;
    if (!row) return null;
    let summary = 'Pedido Kuota Agentic Commerce';
    try {
      const arr = JSON.parse(String(row.items_json || '[]'));
      if (Array.isArray(arr) && arr.length > 0) {
        summary = arr
          .slice(0, 2)
          .map((i: any) => `${Number(i?.qty || 1)}x ${String(i?.name || 'Producto')}`)
          .join(' + ')
          .slice(0, 80);
      }
    } catch {
      /* fallback */
    }
    return {
      merchantName: String(row.store_name || row.business_name || 'Comercio Kuota'),
      amountText: formatSoles(Number(row.total_cents || 0)),
      concept: summary
    };
  } catch {
    return null;
  }
}

function orderPayHtml(sandbox: boolean, og?: PayOgMeta): string {
  const title = og?.title || 'Pagar orden con 360 Pay · Kuota';
  const desc = og?.description || 'Completa el pago de tu pedido con 360 Pay (Yape, Plin o tu banco) sin custodia de dinero.';
  const ogTags = og
    ? `
<meta name="description" content="${escMeta(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Kuota">
<meta property="og:locale" content="es_PE">
<meta property="og:title" content="${escMeta(title)}">
<meta property="og:description" content="${escMeta(desc)}">
<meta property="og:url" content="${escMeta(og.url)}">
<meta property="og:image" content="${escMeta(og.imageUrl)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escMeta(title)}">
<meta name="twitter:description" content="${escMeta(desc)}">
<meta name="twitter:image" content="${escMeta(og.imageUrl)}">`
    : '';
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#E6EDFD">${ogTags}
<link rel="icon" type="image/png" href="/brand/LogoKuota_.png">
<link rel="icon" type="image/svg+xml" href="/kuota-icon.svg">
<link rel="stylesheet" href="/fonts/kuota-fonts.css">
<title>${escMeta(title)}</title>
<style>
:root{--brand:#1A3BB0;--ink:#0B2545;--mut:#4A5F7E;--line:#AFC5F6;--bg:#E6EDFD;--surface:#FFFEFF;--soft:#D6E3FC;--ok:#15803d;--err:#d92d20}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html,body{min-height:100%}
body{font-family:'Inter',system-ui,-apple-system,sans-serif;color:var(--ink);background:var(--bg);display:flex;justify-content:center;padding:max(18px,env(safe-area-inset-top)) 16px max(28px,env(safe-area-inset-bottom));-webkit-font-smoothing:antialiased}
h1,h2,h3,.brand,.m-name,.amount,.pay,.code .val{font-family:'Plus Jakarta Sans','Inter',system-ui,sans-serif}
.wrap{width:100%;max-width:480px;display:flex;flex-direction:column;gap:14px}
.topbar{display:flex;align-items:center;justify-content:space-between;padding:4px 2px 0}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:19px;color:var(--ink);letter-spacing:-.02em}
.brand img{height:28px;width:auto;display:block;object-fit:contain}
.secure{display:flex;align-items:center;gap:6px;font-size:11.5px;font-weight:700;color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:5px 12px}
.secure svg{width:13px;height:13px;color:var(--brand)}
.card{background:var(--surface);border:1px solid rgba(175,197,246,.72);border-radius:28px;box-shadow:0 10px 28px rgba(11,37,69,.08);overflow:hidden}
.hero{background:var(--brand);color:#FFFEFF;padding:22px 22px 24px;position:relative}
.hero:after{content:"";position:absolute;right:-36px;top:-36px;width:136px;height:136px;border-radius:50%;background:rgba(255,254,255,.08)}
.merchant{display:flex;align-items:center;gap:12px;position:relative;z-index:1}
.avatar{width:44px;height:44px;border-radius:999px;background:rgba(255,254,255,.16);border:1px solid rgba(255,254,255,.28);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:15px;overflow:hidden;flex:none}
.avatar img{width:100%;height:100%;object-fit:cover;display:block}
.m-name{font-size:15.5px;font-weight:700;line-height:1.25;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.m-sub{font-size:12px;color:#AFC5F6;margin-top:2px}
.vbadge{display:inline-flex;align-items:center;gap:3px;font-size:10.5px;font-weight:700;background:rgba(255,254,255,.18);border-radius:999px;padding:2px 8px}
.amount-row{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin-top:18px;position:relative;z-index:1}
.amount-label{font-size:12px;color:#AFC5F6;font-weight:600}
.amount{font-size:38px;font-weight:800;letter-spacing:-.03em;line-height:1.05;margin-top:3px;font-variant-numeric:tabular-nums}
.amount small{font-size:19px;font-weight:700;opacity:.92;margin-right:3px}
.ord-pill{font-size:11px;font-weight:700;background:rgba(255,254,255,.15);border:1px solid rgba(255,254,255,.24);border-radius:999px;padding:5px 11px;white-space:nowrap}
.body{padding:20px}
.items{background:#F6F9FE;border:1px solid rgba(175,197,246,.65);border-radius:20px;padding:12px 14px;margin-bottom:16px}
.items-hd{font-size:11px;font-weight:700;color:var(--mut);text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px}
.item-row{display:flex;justify-content:space-between;gap:10px;font-size:13px;padding:5px 0;border-bottom:1px solid rgba(175,197,246,.35)}
.item-row:last-child{border-bottom:0}
.item-row b{font-variant-numeric:tabular-nums;white-space:nowrap}
.code-card{display:flex;flex-direction:column;gap:8px;background:#F6F9FE;border:1.5px solid var(--line);border-radius:22px;padding:16px 18px}
.code-top{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.code-badge{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:700;color:var(--brand);background:var(--bg);border:1px solid var(--line);border-radius:999px;padding:4px 10px}
.code-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.code .lbl{font-size:11px;font-weight:700;color:var(--mut);text-transform:uppercase;letter-spacing:.05em}
.code .val{font-size:24px;font-weight:800;color:var(--brand);letter-spacing:.04em;font-variant-numeric:tabular-nums;word-break:break-all}
.code .exp{font-size:11.5px;color:var(--mut)}
.copy{border:1.5px solid var(--brand);background:#FFFEFF;color:var(--brand);border-radius:999px;padding:9px 16px;font:inherit;font-size:12.5px;font-weight:700;cursor:pointer;transition:.15s;min-height:40px}
.copy.done{background:var(--brand);color:#FFFEFF}
.sec-label{font-size:12.5px;font-weight:700;color:var(--ink);margin:16px 0 8px}
.methods{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.method{border:1.5px solid rgba(175,197,246,.85);background:#FFFEFF;border-radius:16px;padding:10px 8px;text-align:center;cursor:pointer;font:inherit;color:var(--ink);font-size:12.5px;font-weight:700;transition:.15s}
.method.sel{border-color:var(--brand);background:#E6EDFD;color:var(--brand)}
.pay{width:100%;margin-top:14px;border:0;border-radius:999px;padding:15px 18px;font-size:15.5px;font-weight:700;color:#FFFEFF;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:9px;background:var(--brand);box-shadow:0 8px 20px rgba(26,59,176,.22);transition:background .15s,transform .08s;text-decoration:none}
.pay:hover{background:var(--ink)}
.pay:disabled{opacity:.7;cursor:progress}
.steps{margin-top:14px;padding:0;list-style:none;counter-reset:s}
.steps li{counter-increment:s;display:flex;gap:10px;align-items:flex-start;font-size:13px;color:var(--ink);padding:5px 0;line-height:1.45}
.steps li:before{content:counter(s);flex:none;width:21px;height:21px;border-radius:50%;background:var(--bg);color:var(--brand);font-weight:800;font-size:11.5px;display:flex;align-items:center;justify-content:center}
.live{display:flex;align-items:center;gap:7px;justify-content:center;margin-top:14px;font-size:12px;color:var(--mut);font-weight:600}
.live i{width:8px;height:8px;border-radius:50%;background:var(--brand);animation:pulse 1.4s infinite}
@keyframes pulse{50%{opacity:.3}}
.err{margin-top:12px;background:#fef3f2;border:1px solid #fecdca;color:#b42318;border-radius:16px;padding:10px 12px;font-size:12.5px;display:none}
.sim{display:flex;gap:8px;align-items:center;background:#FFFEFF;border:1px solid var(--line);color:var(--ink);border-radius:16px;padding:10px 14px;font-size:12px;line-height:1.4}
.center{padding:32px 22px 28px;text-align:center}
.bigico{width:68px;height:68px;border-radius:50%;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;background:#dcfce7;color:var(--ok)}
.bigico.bad{background:#fef3f2;color:var(--err)}
.bigico svg{width:32px;height:32px}
.receipt{margin-top:18px;border:1px solid var(--line);border-radius:20px;padding:6px 16px;text-align:left;background:#F6F9FE}
.receipt div{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid rgba(175,197,246,.45);font-size:13px}
.receipt div:last-child{border:0}
.receipt span{color:var(--mut)}
.foot{text-align:center;font-size:11.5px;color:var(--mut);line-height:1.5;padding:0 8px}
.foot a{color:var(--brand);font-weight:600;text-decoration:none}
.skel{padding:22px}.sk{border-radius:14px;background:linear-gradient(90deg,#E6EDFD 25%,#F6F9FE 50%,#E6EDFD 75%);background-size:200% 100%;animation:sh 1.2s infinite}
@keyframes sh{to{background-position:-200% 0}}
.spin{width:18px;height:18px;border:2.5px solid rgba(255,254,255,.35);border-top-color:#FFFEFF;border-radius:50%;animation:sp .7s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div class="brand"><img src="/brand/KuotaLogotipo.png" alt="Kuota"></div>
    <div class="secure"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>360 Pay · Cero custodia</div>
  </div>
  ${sandbox ? '<div class="sim"><span>⚡</span><span><b>Entorno Sandbox 360 Pay activo.</b> Puedes probar la confirmación instantánea con Yape, Plin o Banco con un clic.</span></div>' : ''}
  <div class="card" id="card">
    <div class="skel">
      <div class="sk" style="height:64px;margin-bottom:16px"></div>
      <div class="sk" style="height:96px;margin-bottom:16px"></div>
      <div class="sk" style="height:120px"></div>
    </div>
  </div>
  <div class="foot">Orden protegida por <b>Kuota Agentic Commerce</b> (Modo A · cero custodia). <a href="/legal/privacidad">Privacidad</a> · <a href="/libro-de-reclamaciones">Libro de Reclamaciones</a></div>
</div>
<script>
(function(){
var parts=location.pathname.split("/").filter(Boolean);
var orderId=parts[parts.length-1]||"";
var SANDBOX=${sandbox ? "true" : "false"};
var method="YAPE";
var poll=null;
var current=null;
var CHECK='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
var CROSS='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;")}
function money(c){return (Number(c||0)/100).toLocaleString("es-PE",{minimumFractionDigits:2,maximumFractionDigits:2})}
function lima(iso){if(!iso)return "";return new Date(iso).toLocaleString("es-PE",{timeZone:"America/Lima",day:"numeric",month:"short",hour:"numeric",minute:"2-digit"})}
function initials(n){var p=String(n||"K").trim().split(" ");return ((p[0]||"K").charAt(0)+(p[1]?p[1].charAt(0):"")).toUpperCase()}
function setCard(h){document.getElementById("card").innerHTML=h}

function stopPoll(){if(poll){clearInterval(poll);poll=null}}

function showPaid(d){
  stopPoll();
  var st=d.store||{};
  var rows='<div><span>Comercio</span><b>'+esc(st.name||"Comercio Kuota")+'</b></div>'+
    '<div><span>Orden</span><b>'+esc(d.order_id)+'</b></div>'+
    '<div><span>Total pagado</span><b>S/ '+money(d.total_cents)+'</b></div>'+
    (d.boleta_number?'<div><span>Boleta SUNAT</span><b>'+esc(d.boleta_number)+'</b></div>':"")+
    (d.delivery_code?'<div><span>Código de entrega</span><b style="color:#1A3BB0;font-size:15px">'+esc(d.delivery_code)+'</b></div>':"");
  var trackBtn=st.tracking_url?'<a class="pay" href="'+esc(st.tracking_url)+'">Seguir mi pedido en vivo →</a>':"";
  setCard('<div class="center"><div class="bigico">'+CHECK+'</div><h2 style="font-size:22px;font-weight:800">¡Pago confirmado!</h2><p style="font-size:13.5px;color:#4A5F7E;margin-top:4px">El comercio ya recibió tu confirmación y reservó tu pedido.</p><div class="receipt">'+rows+'</div>'+trackBtn+'</div>');
}

function showErrorState(title,msg){
  stopPoll();
  setCard('<div class="center"><div class="bigico bad">'+CROSS+'</div><h2 style="font-size:20px;font-weight:800">'+esc(title)+'</h2><p style="font-size:13.5px;color:#4A5F7E;margin-top:6px">'+esc(msg)+'</p></div>');
}

function copyText(txt,btn){
  function ok(){btn.textContent="¡Código copiado!";btn.className="copy done";setTimeout(function(){btn.textContent="Copiar código";btn.className="copy"},1800)}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(txt).then(ok,fb);return}
  fb();
  function fb(){var t=document.createElement("textarea");t.value=txt;t.style.position="fixed";t.style.opacity="0";document.body.appendChild(t);t.select();try{document.execCommand("copy")}catch(e){}document.body.removeChild(t);ok()}
}

function renderOrder(d){
  current=d;
  if(d.is_paid){showPaid(d);return}
  if(d.status==="CANCELLED"||d.status==="REJECTED"){
    showErrorState("Orden cancelada","Esta orden fue cancelada antes del pago y el stock reservado fue liberado.");
    return;
  }
  var st=d.store||{};
  var pay=d.payment||{};
  var pcode=pay.payment_code||d.order_id;
  var itemsHtml="";
  var list=d.items||[];
  for(var i=0;i<list.length;i++){
    var it=list[i];
    itemsHtml+='<div class="item-row"><span>'+esc(it.qty+"x "+it.name+(it.variant?" ("+it.variant+")":""))+'</span><b>S/ '+money(Number(it.price_cents||0)*Number(it.qty||1))+'</b></div>';
  }
  if(Number(d.shipping_cents||0)>0){
    itemsHtml+='<div class="item-row"><span style="color:#4A5F7E">Envío ('+esc(d.delivery_type)+')</span><b>S/ '+money(d.shipping_cents)+'</b></div>';
  }
  var sub=[st.city,st.ruc_masked?("RUC "+st.ruc_masked):null].filter(Boolean).join(" · ");
  var html='<div class="hero">'+
    '<div class="merchant"><div class="avatar">'+(st.avatar_url?'<img alt="" src="'+esc(st.avatar_url)+'">':esc(initials(st.name)))+'</div>'+
    '<div><div class="m-name">'+esc(st.name)+(st.verified?' <span class="vbadge">✓ RUC verificado</span>':"")+'</div><div class="m-sub">'+esc(sub)+'</div></div></div>'+
    '<div class="amount-row"><div><div class="amount-label">Total con IGV incluido</div><div class="amount"><small>S/</small>'+money(d.total_cents)+'</div></div><span class="ord-pill">'+esc(d.order_id)+'</span></div>'+
    '</div>'+
    '<div class="body">'+
    '<div class="items"><div class="items-hd">Resumen de tu pedido</div>'+itemsHtml+'</div>'+
    '<div class="code-card code"><div class="code-top"><span class="lbl">Código de pago 360 Pay</span><span class="code-badge">Pago de servicios · 360pay</span></div>'+
    '<div class="code-row"><div class="val" id="pcode">'+esc(pcode)+'</div><button type="button" class="copy" id="copy-btn">Copiar código</button></div>'+
    (pay.expires_at?'<div class="exp">Vence: '+esc(lima(pay.expires_at))+'</div>':"")+'</div>'+
    (SANDBOX
      ? '<div class="sim" data-simulated-banner="true" role="status" style="margin-bottom:14px"><span>🧪</span><span><b>Pago simulado (modo prueba).</b> Este pago no mueve dinero real.</span></div>'+
        '<div class="sec-label">Confirmar pago ahora (simulador · Yape · Plin · Banco)</div>'+
        '<div class="methods" id="methods">'+
        '<button type="button" class="method sel" data-m="YAPE">Yape</button>'+
        '<button type="button" class="method" data-m="PLIN">Plin</button>'+
        '<button type="button" class="method" data-m="BANK">Banco / Tarjeta</button></div>'+
        '<div class="err" id="err"></div>'+
        '<button type="button" class="pay" id="pay-btn"><span>Pagar S/ '+money(d.total_cents)+' (simulado)</span></button>'
      : '<div class="err" id="err"></div>')+
    '<ol class="steps">'+
    '<li><span>Abre <b>Yape</b> (<i>Yapear Servicios</i>), <b>Plin</b> o tu banca móvil (BCP, BBVA, Interbank, Scotiabank).</span></li>'+
    '<li><span>Elige <b>Pago de servicios → 360pay</b> e ingresa el código <b>'+esc(pcode)+'</b>.</span></li>'+
    '<li><span>Apenas confirmes en tu banco, esta pantalla actualizará tu pago y mostrará tu <b>boleta electrónica SUNAT</b> automáticamente (tu código de entrega llega en la app Kuota y WhatsApp).</span></li>'+
    '</ol>'+
    '<div class="live"><i></i>Sincronizando estado del pago en tiempo real…</div>'+
    '</div>';
  setCard(html);

  var cb=document.getElementById("copy-btn");
  if(cb)cb.addEventListener("click",function(){copyText(pcode,cb)});

  var mBtns=document.querySelectorAll(".method");
  Array.prototype.forEach.call(mBtns,function(b){
    b.addEventListener("click",function(){
      method=b.getAttribute("data-m")||"YAPE";
      Array.prototype.forEach.call(mBtns,function(x){x.className="method"+(x.getAttribute("data-m")===method?" sel":"")});
    });
  });

  var pb=document.getElementById("pay-btn");
  if(pb&&SANDBOX){
    pb.addEventListener("click",function(){
      pb.disabled=true;
      pb.innerHTML='<span class="spin"></span><span>Confirmando con 360 Pay…</span>';
      var errEl=document.getElementById("err");
      if(errEl)errEl.style.display="none";
      fetch("/api/v1/sandbox/360pay/pay-order",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({order_id:d.order_id,payment_code:pcode,method:method})
      }).then(function(r){return r.json()}).then(function(resp){
        if(resp.error&&(!resp.error.code||resp.error.code!=="ALREADY_PAID")){
          pb.disabled=false;
          pb.innerHTML='<span>💳 Pagar S/ '+money(d.total_cents)+' con 360 Pay</span>';
          if(errEl){errEl.textContent=resp.error.message||"No pudimos procesar el pago.";errEl.style.display="block"}
          return;
        }
        loadInfo();
      }).catch(function(){
        pb.disabled=false;
        pb.innerHTML='<span>💳 Pagar S/ '+money(d.total_cents)+' con 360 Pay</span>';
        if(errEl){errEl.textContent="Error de conexión. Inténtalo de nuevo.";errEl.style.display="block"}
      });
    });
  }

  stopPoll();
  poll=setInterval(loadInfo,4000);
}

function loadInfo(){
  fetch("/api/v1/public/orders/"+encodeURIComponent(orderId)+"/pay-info")
    .then(function(r){if(r.status===404)throw {notFound:true};return r.json()})
    .then(function(d){
      if(d.error){showErrorState("Orden no disponible",d.error.message||"Verifica el enlace de pago.");return}
      renderOrder(d);
    })
    .catch(function(e){
      if(e&&e.notFound)showErrorState("Orden no encontrada","Revisa que el enlace de tu Botón de Pago esté completo.");
      else if(!current)showErrorState("Sin conexión","No pudimos cargar la orden de pago. Intenta recargar en unos segundos.");
    });
}
loadInfo();
})();
</script>
</body>
</html>`;
}

payPageRouter.get('/order/:orderId/og.svg', async (req, res) => {
  const info = await resolveOrderOgData(String(req.params.orderId || ''));
  const merchantName = info?.merchantName || 'Comercio Kuota';
  const amountText = info?.amountText || '360 Pay';
  const concept = info?.concept || 'Orden verificada con boleta electrónica';
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">` +
      `<rect width="1200" height="630" fill="#1A3BB0"/>` +
      `<circle cx="1040" cy="120" r="210" fill="rgba(255,254,255,0.08)"/>` +
      `<rect x="72" y="72" width="320" height="48" rx="24" fill="rgba(255,254,255,0.16)"/>` +
      `<text x="232" y="103" text-anchor="middle" fill="#FFFEFF" font-family="Plus Jakarta Sans,Inter,system-ui,sans-serif" font-size="20" font-weight="700">360 PAY · CERO CUSTODIA</text>` +
      `<text x="72" y="245" fill="#AFC5F6" font-family="Plus Jakarta Sans,Inter,system-ui,sans-serif" font-size="38" font-weight="600">${escMeta(merchantName.slice(0, 36))}</text>` +
      `<text x="72" y="365" fill="#FFFEFF" font-family="Plus Jakarta Sans,Inter,system-ui,sans-serif" font-size="96" font-weight="700">${escMeta(amountText)}</text>` +
      `<text x="72" y="435" fill="#E6EDFD" font-family="Inter,system-ui,sans-serif" font-size="30" font-weight="500">${escMeta(concept.slice(0, 56))}</text>` +
      `<rect x="72" y="490" width="440" height="64" rx="32" fill="#FFFEFF"/>` +
      `<text x="292" y="531" text-anchor="middle" fill="#1A3BB0" font-family="Plus Jakarta Sans,Inter,system-ui,sans-serif" font-size="25" font-weight="700">Pagar con Yape · Plin · Banco</text>` +
      `</svg>`
  );
});

payPageRouter.get('/order/:orderId', async (req, res) => {
  if (isSandboxBlocked()) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res
      .status(503)
      .type('html')
      .send('<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Pagos pausados · Kuota</title></head><body style="font-family:system-ui,sans-serif;padding:32px;text-align:center"><h1>Pagos temporalmente pausados</h1><p>El servidor está en modo degradado de seguridad. Intenta nuevamente en unos minutos.</p></body></html>');
  }
  const orderId = String(req.params.orderId || '').trim();
  const origin = requestOrigin(req);
  const info = await resolveOrderOgData(orderId);
  const og: PayOgMeta = {
    title: info ? `Pagar ${info.amountText} en ${info.merchantName} · Kuota 360 Pay` : 'Pagar orden con 360 Pay · Kuota',
    description: info
      ? `${info.concept} · Completa tu pago con Yape, Plin o tu banco vía 360 Pay.`
      : 'Completa el pago de tu pedido con Yape, Plin o tu banco vía 360 Pay.',
    url: `${origin}/pay/order/${encodeURIComponent(orderId)}`,
    imageUrl: `${origin}/pay/order/${encodeURIComponent(orderId)}/og.svg`
  };
  res.removeHeader('Content-Security-Policy');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; font-src 'self'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"
  );
  res.removeHeader('Cache-Control');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(orderPayHtml(isSandboxEnabled(), og));
});

payPageRouter.get('/:code/og.svg', async (req, res) => {
  const info = await resolvePayOgData(String(req.params.code || ''));
  const merchantName = info?.merchantName || 'Comercio Kuota';
  const amountText = info?.amountText || 'Pago seguro';
  const concept = info?.concept || 'Paga con Yape, Plin o tarjeta';
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">` +
      `<rect width="1200" height="630" fill="#1A3BB0"/>` +
      `<circle cx="1040" cy="120" r="210" fill="rgba(255,254,255,0.08)"/>` +
      `<rect x="72" y="72" width="248" height="48" rx="24" fill="rgba(255,254,255,0.16)"/>` +
      `<text x="196" y="103" text-anchor="middle" fill="#FFFEFF" font-family="Plus Jakarta Sans,Inter,system-ui,sans-serif" font-size="21" font-weight="700">COBRO VERIFICADO</text>` +
      `<text x="72" y="245" fill="#AFC5F6" font-family="Plus Jakarta Sans,Inter,system-ui,sans-serif" font-size="38" font-weight="600">${escMeta(merchantName.slice(0, 36))}</text>` +
      `<text x="72" y="365" fill="#FFFEFF" font-family="Plus Jakarta Sans,Inter,system-ui,sans-serif" font-size="96" font-weight="700">${escMeta(amountText)}</text>` +
      `<text x="72" y="435" fill="#E6EDFD" font-family="Inter,system-ui,sans-serif" font-size="30" font-weight="500">${escMeta(concept.slice(0, 56))}</text>` +
      `<rect x="72" y="490" width="408" height="64" rx="32" fill="#FFFEFF"/>` +
      `<text x="276" y="531" text-anchor="middle" fill="#1A3BB0" font-family="Plus Jakarta Sans,Inter,system-ui,sans-serif" font-size="25" font-weight="700">Pagar con Yape · Plin · Tarjeta</text>` +
      `</svg>`
  );
});

// GET /pay/:code — página HTML sin sesión con OpenGraph dinámico para WhatsApp
payPageRouter.get('/:code', async (req, res) => {
  if (isSandboxBlocked()) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res
      .status(503)
      .type('html')
      .send('<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Pagos pausados · Kuota</title></head><body style="font-family:system-ui,sans-serif;padding:32px;text-align:center"><h1>Pagos temporalmente pausados</h1><p>El servidor está en modo degradado de seguridad. Intenta nuevamente en unos minutos.</p></body></html>');
  }
  const code = String(req.params.code || '').trim();
  const origin = requestOrigin(req);
  const info = await resolvePayOgData(code);
  const og: PayOgMeta = {
    title: info ? `Pagar ${info.amountText} a ${info.merchantName} · Kuota` : 'Pagar con Kuota',
    description: info
      ? `${info.concept} · Paga con Yape, Plin o tarjeta de forma segura con Kuota.`
      : 'Paga de forma rápida y segura con Yape, Plin o tarjeta a través de Kuota.',
    url: `${origin}/pay/${encodeURIComponent(code)}`,
    imageUrl: `${origin}/pay/${encodeURIComponent(code)}/og.svg`
  };

  // Headers específicos para la página web del cliente (distinto del API)
  res.removeHeader('Content-Security-Policy');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; font-src 'self'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"
  );
  res.removeHeader('Cache-Control');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(payHtml(isSandboxEnabled(), og));
});
