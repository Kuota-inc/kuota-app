// Páginas legales públicas (Privacidad, Términos) y Libro de Reclamaciones virtual.
//   GET  /legal/privacidad   GET /legal/terminos   GET /reclamaciones
//   POST /api/v1/complaints  (registra el reclamo o queja y devuelve el número de hoja)
// Datos de la empresa (razón social, RUC, domicilio, correo) salen de variables de entorno:
// KUOTA_COMPANY_NAME, KUOTA_COMPANY_RUC, KUOTA_COMPANY_ADDRESS, KUOTA_CONTACT_EMAIL.
import { Router, type Request, type Response } from 'express';
import { randomInt } from 'node:crypto';
import { db } from '../db/database.js';
import { randomId, sha256Hex } from '../security/crypto.js';
import { rateLimit } from '../security/guards.js';
import { clientIp, fail } from '../security/http.js';
import { nowIso } from '../security/time.js';
import { notifyComplaintCreated } from '../services/complaints.js';

export const KUOTA_LEGAL_VERSION = '2026.3';

export const RNPDP_DATA_BANKS_MANIFEST = [
  {
    code: 'BD-KUOTA-01',
    name: 'Comercios y Usuarios de Caja',
    holder_categories: ['Comerciantes personas naturales con negocio', 'Representantes legales', 'Cajeros autorizados'],
    data_types: ['Nombres y apellidos', 'DNI / CE / RUC', 'Celular y correo', 'Dirección comercial', 'Ventas, boletas y CCI de liquidación'],
    purpose: 'Gestión contractual de cuentas comerciales, validación de notificaciones Yape/Plin autorizadas, cobros KuotaPay, emisión de comprobantes y liquidación bancaria',
    retention: 'Vigencia contractual + 5 años conforme a normativa tributaria (SUNAT) y prevención de fraude'
  },
  {
    code: 'BD-KUOTA-02',
    name: 'Compradores Kuota Agentic Commerce',
    holder_categories: ['Consumidores finales y compradores registrados'],
    data_types: ['Nombre completo', 'Celular y correo', 'Preferencias de compra', 'Límites de gasto autorizados con PIN', 'Historial de órdenes 360 Pay'],
    purpose: 'Operación de compras asistidas por IA (Rocki / conectores MCP), control estricto de topes de gasto, emisión de órdenes 360 Pay (cero custodia) y entrega de pedidos',
    retention: 'Vigencia de la cuenta + 5 años bloqueados sobre comprobantes de pago'
  },
  {
    code: 'BD-KUOTA-03',
    name: 'Verificación Biométrica e Identidad (KYC)',
    holder_categories: ['Titulares de cuentas comerciales en proceso de verificación o recuperación de PIN'],
    data_types: ['Procesamiento efímero en memoria RAM de DNI/CE y selfie (cero almacenamiento de imágenes ni plantillas biométricas)', 'Validación documental y prueba de vida 3D delegadas en Didit Identity + metadatos técnicos no biométricos y cotejo RENIEC/SUNAT'],
    purpose: 'Verificación fehaciente de identidad con consentimiento biométrico separado (Art. 13.6 Ley 29733), prevención de suplantación (Didit + pre-filtro facial efímero 1:1 en Rust cuando está activo) y seguridad de operaciones financieras',
    retention: 'Imágenes: 0 segundos en disco/BD (solo RAM); evaluaciones técnicas faciales: máx. 180 días (purga automática y al ejercer ARCO); estado KYC y auditoría antifraude: vigencia contractual + 5 años bloqueados'
  },
  {
    code: 'BD-KUOTA-04',
    name: 'Libro de Reclamaciones y Solicitudes ARCO',
    holder_categories: ['Consumidores, usuarios y titulares de datos personales'],
    data_types: ['Nombre completo', 'DNI / RUC / CE', 'Celular, correo y domicilio', 'Detalle del reclamo, queja o solicitud ARCO'],
    purpose: 'Atención de Hojas de Reclamación en máx. 15 días hábiles (Ley N.° 29571 / Ley N.° 31435) y solicitudes de derechos ARCO en los plazos de la Ley N.° 29733',
    retention: 'Mínimo 2 años desde la respuesta conforme al Código de Protección y Defensa del Consumidor'
  },
  {
    code: 'BD-KUOTA-05',
    name: 'Prospectos Comerciales y Aliados',
    holder_categories: ['Emprendedores, comercios interesados y contactos B2B'],
    data_types: ['Nombre o nombre comercial', 'Rubro y ciudad', 'Celular WhatsApp y correo de contacto'],
    purpose: 'Atención de solicitudes de afiliación a Kuota y envío de comunicaciones comerciales cuando exista consentimiento separado (opt-in)',
    retention: 'Hasta la revocación del consentimiento o máximo 24 meses sin interacción'
  }
] as const;

export const CROSS_BORDER_PROCESSORS_MANIFEST = [
  {
    recipient: 'Railway Corp.',
    country: 'Estados Unidos (US-East · región iad)',
    role: 'Encargado de infraestructura principal (API Rust, PostgreSQL 18, bucket S3 y worker facial privado)',
    purpose: 'Ejecución del servidor API principal 100 % Rust (kuota-server), base de datos PostgreSQL 18 cifrada, almacenamiento S3 kuota-media y microservicio privado opcional kuota-face-worker (solo RAM, apagado por defecto)',
    safeguards: 'Acuerdo de procesamiento de datos (DPA), SOC 2 Type II, TLS 1.3 + AES-256 en reposo, HMAC-SHA256 inter-servicio y cero almacenamiento de imágenes o plantillas biométricas'
  },
  {
    recipient: 'Vercel Inc.',
    country: 'Estados Unidos (US-East)',
    role: 'Encargado de infraestructura web y portales',
    purpose: 'Ejecución de portales web (kuota.pro, Kuota Studio) y distribución cifrada TLS 1.3',
    safeguards: 'Acuerdo de procesamiento de datos (DPA), SOC 2 Type II, ISO 27001 y cifrado en tránsito'
  },
  {
    recipient: 'Google LLC (Google Cloud, Gemini AI y Google Play Integrity)',
    country: 'Estados Unidos',
    role: 'Encargado de inferencia de IA multimodal y seguridad de dispositivos',
    purpose: 'Comprensión conversacional y de voz de Rocki IA, reconocimiento visual de productos (Kuota Lens) y atestación criptográfica Android',
    safeguards: 'API empresarial sin entrenamiento de modelos con datos del titular, ISO 27001/27701 y DPA Cloud'
  },
  {
    recipient: 'Meta Platforms, Inc.',
    country: 'Estados Unidos',
    role: 'Encargado de mensajería transaccional',
    purpose: 'Envío de códigos de verificación OTP y canal oficial WhatsApp Business Cloud API',
    safeguards: 'Cifrado TLS, términos de tratamiento de datos empresariales de Meta y autenticación firmada HMAC'
  },
  {
    recipient: 'Didit Identity',
    country: 'Unión Europea / Estados Unidos',
    role: 'Encargado especializado de verificación biométrica KYC',
    purpose: 'Validación documental de DNI/CE y prueba de vida facial antifraude',
    safeguards: 'Estándares RGPD (UE), cifrado extremo a extremo y webhooks firmados criptográficamente'
  },
  {
    recipient: 'Resend, Inc.',
    country: 'Estados Unidos',
    role: 'Encargado de correo electrónico transaccional',
    purpose: 'Entrega de constancias de Hojas de Reclamación, alertas de seguridad y notificaciones operativas',
    safeguards: 'DPA empresarial, TLS obligatorio, DKIM/SPF y retención mínima de cabeceras'
  },
  {
    recipient: 'Functional Software, Inc. (Sentry)',
    country: 'Estados Unidos',
    role: 'Encargado de observabilidad y diagnóstico técnico',
    purpose: 'Detección temprana de errores técnicos en backend y aplicación con redacción automática de PII',
    safeguards: 'Filtro previo de datos personales antes del envío, SOC 2 Type II y DPA vigente'
  }
] as const;

let legalConsentsTableReady = false;
async function ensureLegalConsentsTable() {
  if (legalConsentsTableReady) return;
  await db.exec(`
    CREATE TABLE IF NOT EXISTS public.legal_consents (
      id TEXT PRIMARY KEY,
      actor_type TEXT NOT NULL,
      actor_id TEXT,
      phone TEXT,
      privacy_version TEXT NOT NULL,
      terms_version TEXT NOT NULL,
      cross_border_accepted BOOLEAN NOT NULL DEFAULT TRUE,
      marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
      biometric_kyc_accepted BOOLEAN NOT NULL DEFAULT FALSE,
      biometric_notice_version TEXT,
      biometric_face_accepted BOOLEAN NOT NULL DEFAULT FALSE,
      biometric_consent_version TEXT,
      biometric_text_sha256 TEXT,
      biometric_revoked_at TEXT,
      source TEXT NOT NULL DEFAULT 'APP',
      ip_hash TEXT,
      created_at TEXT NOT NULL
    );
  `);
  legalConsentsTableReady = true;
}

export async function recordLegalConsent(params: {
  actorType: 'MERCHANT' | 'BUYER' | 'VISITOR';
  actorId?: string | null;
  phone?: string | null;
  privacyVersion?: string;
  termsVersion?: string;
  crossBorderAccepted?: boolean;
  marketingOptIn?: boolean;
  biometricKycAccepted?: boolean;
  biometricNoticeVersion?: string | null;
  biometricFaceAccepted?: boolean;
  biometricConsentVersion?: string | null;
  biometricTextSha256?: string | null;
  source?: string;
  ip?: string | null;
}) {
  await ensureLegalConsentsTable();
  const id = randomId('cns', 10);
  const ts = nowIso();
  const cleanPhone = params.phone ? `+51${String(params.phone).replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '').slice(-9)}` : null;
  const bioAccepted = Boolean(params.biometricKycAccepted || params.biometricFaceAccepted);
  const bioVersion = bioAccepted
    ? params.biometricNoticeVersion || params.biometricConsentVersion || KUOTA_LEGAL_VERSION
    : null;
  await db.run(
    `INSERT INTO public.legal_consents (
       id, actor_type, actor_id, phone, privacy_version, terms_version,
       cross_border_accepted, marketing_opt_in,
       biometric_kyc_accepted, biometric_notice_version,
       biometric_face_accepted, biometric_consent_version, biometric_text_sha256,
       source, ip_hash, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    params.actorType,
    params.actorId ?? null,
    cleanPhone && cleanPhone.length === 12 ? cleanPhone : null,
    params.privacyVersion || KUOTA_LEGAL_VERSION,
    params.termsVersion || KUOTA_LEGAL_VERSION,
    params.crossBorderAccepted !== false,
    Boolean(params.marketingOptIn),
    bioAccepted,
    bioVersion,
    bioAccepted,
    bioVersion,
    bioAccepted ? params.biometricTextSha256 || null : null,
    (params.source || 'APP').slice(0, 40),
    params.ip ? sha256Hex(params.ip).slice(0, 32) : null,
    ts
  );
  return { id, version: KUOTA_LEGAL_VERSION, recorded_at: ts };
}

export const legalRouter = Router();

const company = () => ({
  name: process.env.KUOTA_COMPANY_NAME || 'Kuota',
  ruc: process.env.KUOTA_COMPANY_RUC || '',
  address: process.env.KUOTA_COMPANY_ADDRESS || '',
  email: process.env.KUOTA_CONTACT_EMAIL || ''
});

const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const STYLE = `
:root{--brand:#1A3BB0;--ink:#0B2545;--mut:#4A5F7E;--line:#AFC5F6;--bg:#E6EDFD;--surface:#FFFEFF}
*{box-sizing:border-box}
body{margin:0;font-family:'Inter',system-ui,-apple-system,sans-serif;color:var(--ink);background:var(--bg);line-height:1.6;-webkit-font-smoothing:antialiased}
header{background:var(--brand);color:#FFFEFF;padding:26px 20px 32px}
header .brand{display:flex;align-items:center;gap:10px;font-family:'Plus Jakarta Sans',sans-serif;font-weight:700;font-size:19px;letter-spacing:-.02em}
header .brand img{width:32px;height:32px;border-radius:999px;display:block;border:1px solid rgba(255,254,255,.24)}
header h1{font-family:'Plus Jakarta Sans',sans-serif;font-size:24px;font-weight:700;letter-spacing:-.02em;margin:14px 0 4px}
header p{margin:0;color:#E6EDFD;font-size:13.5px}
main{max-width:760px;margin:-16px auto 40px;background:var(--surface);border:1px solid rgba(175,197,246,.65);border-radius:24px;padding:24px 22px 30px;box-shadow:0 4px 16px rgba(11,37,69,.06)}
h2{font-family:'Plus Jakarta Sans',sans-serif;font-size:16px;font-weight:700;color:var(--ink);margin:22px 0 6px}
p,li{font-size:14.5px;color:var(--mut)}
ul{padding-left:20px}
a{color:var(--brand);font-weight:500}
.note{background:var(--bg);border:1px solid rgba(175,197,246,.7);border-radius:16px;padding:12px 14px;font-size:13px;color:var(--ink)}
label{display:block;font-family:'Plus Jakarta Sans',sans-serif;font-size:13px;font-weight:600;color:var(--ink);margin:14px 0 5px}
input,select,textarea{width:100%;font:inherit;font-size:15px;padding:12px 14px;border:1px solid var(--line);border-radius:16px;background:var(--surface);color:var(--ink)}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--brand);box-shadow:0 0 0 3px rgba(26,59,176,.14)}
textarea{min-height:110px;resize:vertical}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media(max-width:520px){.row{grid-template-columns:1fr}}
button{margin-top:20px;width:100%;border:0;border-radius:999px;padding:15px;font-family:'Plus Jakarta Sans',sans-serif;font-weight:600;font-size:15.5px;color:#FFFEFF;background:var(--brand);cursor:pointer}
button:hover{background:var(--ink)}
button:disabled{opacity:.6;cursor:progress}
.err{display:none;margin-top:14px;background:#fef3f2;border:1px solid #fecdca;color:#b42318;border-radius:16px;padding:10px 12px;font-size:13.5px}
.ok{text-align:center;padding:10px 0}
.ok .code{display:inline-block;margin:10px 0;font-family:'Plus Jakarta Sans',sans-serif;font-size:22px;font-weight:700;letter-spacing:1px;background:var(--bg);color:var(--brand);border-radius:16px;padding:8px 18px}
table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}
th,td{text-align:left;padding:10px 11px;border-bottom:1px solid rgba(175,197,246,.55);vertical-align:top}
th{font-family:'Plus Jakarta Sans',sans-serif;font-weight:700;color:var(--ink);background:var(--bg)}
td{color:var(--mut)}
.tbl-wrap{overflow-x:auto;border:1px solid rgba(175,197,246,.65);border-radius:16px;margin:12px 0}
.pill-code{display:inline-block;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;font-weight:700;background:var(--bg);color:var(--brand);padding:2px 8px;border-radius:999px}
footer{text-align:center;font-size:12px;color:var(--mut);padding:0 20px 30px}
`;

function page(title: string, subtitle: string, body: string, extraScript = ''): string {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#E6EDFD"><link rel="icon" type="image/png" href="/brand/LogoKuota_.png"><link rel="icon" type="image/svg+xml" href="/kuota-icon.svg"><link rel="stylesheet" href="/fonts/kuota-fonts.css"><title>${esc(title)} · Kuota</title><style>${STYLE}</style></head><body>
<header><div class="brand"><img src="/brand/LogoKuota_.png" alt="Kuota"><span>Kuota</span></div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></header>
<main>${body}</main>
<footer>© ${new Date().getFullYear()} Kuota · <a href="/legal/privacidad">Privacidad</a> · <a href="/legal/terminos">Términos</a> · <a href="/legal/transferencias-internacionales">Flujo internacional</a> · <a href="/legal/rnpdp">Bancos RNPDP</a> · <a href="/legal/eliminar-cuenta">Eliminar cuenta</a> · <a href="/reclamaciones">Libro de Reclamaciones</a></footer>
${extraScript ? `<script>${extraScript}</script>` : ''}</body></html>`;
}

function send(res: Response, html: string) {
  res.removeHeader('Content-Security-Policy');
  res.setHeader('Content-Security-Policy', "default-src 'self'; font-src 'self'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.type('html').send(html);
}

function contactLine(): string {
  const c = company();
  const parts = [c.email ? `correo <a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : '', 'el <a href="/reclamaciones">Libro de Reclamaciones virtual</a>'].filter(Boolean);
  return parts.join(' o por ');
}

function renderCrossBorderTableHtml(): string {
  return `<div class="tbl-wrap"><table><thead><tr><th>Encargado destinatario</th><th>País / Región</th><th>Finalidad y garantías</th></tr></thead><tbody>${CROSS_BORDER_PROCESSORS_MANIFEST.map(
    (p) =>
      `<tr><td><b style="color:var(--ink)">${esc(p.recipient)}</b><br><span style="font-size:11.5px">${esc(p.role)}</span></td><td>${esc(p.country)}</td><td>${esc(p.purpose)}<br><span style="font-size:11.5px;color:var(--ink)">Garantías: ${esc(p.safeguards)}</span></td></tr>`
  ).join('')}</tbody></table></div>`;
}

function renderRnpdpTableHtml(): string {
  return `<div class="tbl-wrap"><table><thead><tr><th>Código</th><th>Banco de datos personales</th><th>Finalidad y conservación</th></tr></thead><tbody>${RNPDP_DATA_BANKS_MANIFEST.map(
    (b) =>
      `<tr><td><span class="pill-code">${esc(b.code)}</span></td><td><b style="color:var(--ink)">${esc(b.name)}</b><br><span style="font-size:11.5px">Titulares: ${esc(b.holder_categories.join(', '))}</span></td><td>${esc(b.purpose)}<br><span style="font-size:11.5px;color:var(--ink)">Conservación: ${esc(b.retention)}</span></td></tr>`
  ).join('')}</tbody></table></div>`;
}

// ----------------------------------------------------------------------------- Privacidad
legalRouter.get('/legal/privacidad', (_req: Request, res: Response) => {
  const c = company();
  const statusNote = c.ruc
    ? ''
    : ' (sociedad S.A.C. en proceso de constitución societaria y obtención de RUC en Perú; los datos registrales definitivos y códigos de inscripción RNPDP se actualizarán en esta página al concluir su asiento)';
  const who = `${esc(c.name)}${c.ruc ? ` (RUC ${esc(c.ruc)})` : ''}${c.address ? `, con domicilio en ${esc(c.address)}` : ''}${statusNote}`;
  send(
    res,
    page(
      'Política de Privacidad',
      `Tratamiento de datos personales · Ley N.° 29733, D.S. N.° 016-2024-JUS y Ley N.° 31814 (IA) · Versión ${KUOTA_LEGAL_VERSION}`,
      `<p>${who}, es titular y responsable del tratamiento de los datos personales recopilados a través de la aplicación móvil <b>Kuota</b>, <b>Kuota Studio</b>, los conectores de <b>Comercio Agéntico (MCP / UCP)</b> y el portal <b>kuota.pro</b>.</p>
<h2>1. Bancos de datos personales (Registro Nacional de Protección de Datos Personales · RNPDP)</h2>
<p>En cumplimiento de la Ley N.° 29733 y su Reglamento aprobado por D.S. N.° 016-2024-JUS, tus datos personales se organizan e inscriben ante la Autoridad Nacional de Protección de Datos Personales (ANPDP - MINJUSDH) en los siguientes bancos de datos (<a href="/legal/rnpdp">ver ficha completa RNPDP</a>):</p>
${renderRnpdpTableHtml()}
<h2>2. Datos personales que tratamos</h2>
<ul>
<li><b>Identificación y validación oficial:</b> nombres y apellidos, DNI, CE o RUC validados con fuentes oficiales peruanas.</li>
<li><b>Contacto:</b> número de celular peruano, correo electrónico y dirección o distrito comercial/de entrega.</li>
<li><b>Verificación biométrica (KYC):</b> validación documental y prueba de vida vía Didit y, solo cuando la segunda opinión facial 1:1 esté habilitada y con tu <b>consentimiento escrito separado</b> (Ley N.° 29733 art. 13.5–6 y D.S. N.° 016-2024-JUS art. 8–9), procesamiento efímero en memoria RAM sin almacenar fotos de DNI, selfies ni plantillas biométricas.</li>
<li><b>Operativos y transaccionales:</b> ventas, boletas electrónicas, cuentas bancarias de liquidación (CCI), límites de gasto configurados por el comprador con su PIN y órdenes de pago 360 Pay (cero custodia de saldos).</li>
<li><b>Notificaciones de abono en Android (Validador Yape y Plin):</b> únicamente cuando el comercio otorga permiso explícito en Android, la app filtra en local notificaciones provenientes exclusivamente de apps financieras autorizadas (Yape, Plin, BCP, BBVA, Interbank, Scotiabank) para registrar monto y código de operación. <b>Jamás accedemos a chats privados, SMS personales, fotos ni contactos.</b></li>
<li><b>Seguridad y auditoría:</b> identificador criptográfico de dispositivo, huella de integridad Android, dirección IP abreviada y bitácora de consentimientos.</li>
</ul>
<h2>3. Consentimiento expreso y finalidades</h2>
<p>Solicitamos tu <b>consentimiento libre, previo, expreso, informado e inequívoco</b> mediante casilla desmarcada por defecto antes de crear tu cuenta, para:</p>
<ul>
<li>Gestionar tu cuenta de comercio o comprador, autenticar tu acceso mediante PIN o biometría y prevenir fraude.</li>
<li>Emitir códigos QR, enlaces KuotaPay y órdenes de pago 360 Pay, conciliar abonos y emitir comprobantes electrónicos.</li>
<li>Operar el asistente de Inteligencia Artificial <b>Rocki</b> y conectores MCP respetando estrictamente tus límites de gasto.</li>
<li>Atender consultas, solicitudes ARCO y Hojas del Libro de Reclamaciones Virtual.</li>
</ul>
<p>El envío de <b>comunicaciones promocionales o publicitarias</b> se solicita en una casilla opcional independiente y puede revocarse en cualquier momento.</p>
<h2>4. Transparencia en Inteligencia Artificial · Rocki (Ley N.° 31814)</h2>
<p>Cuando interactúas con <b>Rocki</b> (en la app Kuota, en WhatsApp o en simuladores web), <b>Rocki siempre te informa desde el primer mensaje que estás conversando con un sistema de Inteligencia Artificial (IA)</b>. Tus conversaciones y notas de voz se utilizan exclusivamente para atender tu solicitud comercial o búsqueda de compra, sin emplearse para entrenar modelos públicos de terceros. Siempre puedes solicitar atención humana o revisar/borrar lo que el agente aprendió en la pestaña <i>Mis preferencias</i>.</p>
<h2>5. Declaración de transferencia internacional de datos (Flujo Transfronterizo)</h2>
<p>Conforme al artículo 15 de la Ley N.° 29733 y el artículo 26 del D.S. N.° 016-2024-JUS, declaramos de forma transparente que para operar infraestructura cloud de alta disponibilidad, mensajería oficial, verificación biométrica e IA multimodal realizamos flujo transfronterizo de datos hacia los siguientes encargados internacionales (<a href="/legal/transferencias-internacionales">ver declaración detallada</a>):</p>
${renderCrossBorderTableHtml()}
<p>Adicionalmente, en territorio peruano operamos con encargados locales sujetos a la Ley N.° 29733 como <b>360 Pay Perú</b> (procesamiento y liquidación de órdenes de pago) y <b>Decolecta Perú</b> (validación documental RENIEC/SUNAT).</p>
<h2>6. Seguridad y notificación de incidentes (48 horas)</h2>
<p>Protegemos tu información con cifrado TLS 1.3 en tránsito, AES-256 en reposo, PIN protegido con <code>scrypt + pepper</code>, sesiones atadas criptográficamente al dispositivo y redacción automática de PII en registros técnicos. Ante cualquier incidente de seguridad que afecte significativamente tus datos personales, notificaremos a la ANPDP y al Centro Nacional de Seguridad Digital dentro del plazo máximo de <b>48 horas</b> previsto en el D.S. N.° 016-2024-JUS.</p>
<h2>7. Derechos ARCO, portabilidad y eliminación de cuenta</h2>
<p>Puedes ejercer gratuitamente tus derechos de <b>acceso, rectificación, cancelación, oposición y portabilidad</b> desde la app (<i>Mi cuenta › Exportar datos ARCO / Eliminar mi cuenta</i>), revocar tu consentimiento biométrico facial en cualquier momento (<code>DELETE /api/v1/merchants/me/biometric-consent</code>) sin perder la trazabilidad de decisiones previas, usar nuestro formulario web <a href="/legal/eliminar-cuenta">/legal/eliminar-cuenta</a> o escribir mediante ${contactLine()}. Atenderemos las solicitudes de cancelación/eliminación en un máximo de <b>10 días hábiles</b>. De no estar conforme, puedes acudir ante la Autoridad Nacional de Protección de Datos Personales (MINJUSDH).</p>
<p class="note">Versión vigente: <b>${KUOTA_LEGAL_VERSION}</b> · Publicada en <b>kuota.pro/privacidad</b> y en la app móvil Kuota.</p>`
    )
  );
});

// ------------------------------------------------ Declaración dedicada de Flujo Transfronterizo
legalRouter.get('/legal/transferencias-internacionales', (_req: Request, res: Response) => {
  send(
    res,
    page(
      'Declaración de Transferencia Internacional de Datos',
      `Flujo transfronterizo de datos personales · Art. 15 Ley N.° 29733 y D.S. N.° 016-2024-JUS · Versión ${KUOTA_LEGAL_VERSION}`,
      `<p>En cumplimiento de la obligación de transparencia e información previa sobre el <b>flujo transfronterizo de datos personales</b> establecida en la Ley N.° 29733 y su Reglamento (D.S. N.° 016-2024-JUS), <b>Kuota</b> declara la relación actualizada de destinatarios y encargados tecnológicos situados fuera de la República del Perú:</p>
${renderCrossBorderTableHtml()}
<h2>Garantías jurídicas y técnicas exigidas</h2>
<ul>
<li>Todos los encargados internacionales operan bajo contratos de encargo de tratamiento (<i>Data Processing Addendum - DPA</i>) que prohíben comercializar o usar los datos para fines distintos a la prestación del servicio de Kuota.</li>
<li>Cifrado obligatorio en tránsito (TLS 1.3) y en reposo (AES-256), certificaciones internacionales SOC 2 Type II / ISO 27001 y políticas de minimización de datos.</li>
<li>Comunicación formal de flujo transfronterizo ante la Autoridad Nacional de Protección de Datos Personales (ANPDP - MINJUSDH) conforme al procedimiento administrativo vigente.</li>
</ul>`
    )
  );
});

// ------------------------------------------------ Inventario público de Bancos de Datos RNPDP
legalRouter.get('/legal/rnpdp', (_req: Request, res: Response) => {
  send(
    res,
    page(
      'Registro de Bancos de Datos Personales (RNPDP)',
      `Inventario normativo ANPDP - MINJUSDH · Ley N.° 29733 y D.S. N.° 016-2024-JUS · Versión ${KUOTA_LEGAL_VERSION}`,
      `<p>Relación oficial de los bancos de datos personales administrados por <b>Kuota</b> para su inscripción y actualización ante el <b>Registro Nacional de Protección de Datos Personales (RNPDP)</b> de la Autoridad Nacional de Protección de Datos Personales del Perú:</p>
${renderRnpdpTableHtml()}
<p class="note">Para ejercer tus derechos ARCO sobre cualquiera de estos bancos de datos, utiliza la opción <b>Mi cuenta</b> en la app, el formulario <a href="/legal/eliminar-cuenta">/legal/eliminar-cuenta</a> o el <a href="/reclamaciones">Libro de Reclamaciones Virtual</a>.</p>`
    )
  );
});

// ------------------------------------------------------------------------------ Términos
legalRouter.get('/legal/terminos', (_req: Request, res: Response) => {
  const c = company();
  const entityNote = c.ruc ? ` (RUC ${esc(c.ruc)})` : ' (sociedad S.A.C. en proceso de constitución en Perú)';
  send(
    res,
    page(
      'Términos y Condiciones',
      `Condiciones generales de uso de App Kuota, KuotaPay, Kuota Studio y Comercio Agéntico · Versión ${KUOTA_LEGAL_VERSION}`,
      `<p>Estos Términos y Condiciones regulan el acceso y uso de la aplicación móvil <b>Kuota</b>, <b>Kuota Studio</b>, los servidores <b>MCP / UCP de Comercio Agéntico</b> y el portal <b>kuota.pro</b> operados por ${esc(c.name)}${entityNote}. Para crear una cuenta debes otorgar tu aceptación expresa junto con nuestra <a href="/legal/privacidad">Política de Privacidad</a> y la <a href="/legal/transferencias-internacionales">Declaración de Transferencia Internacional de Datos</a>.</p>
<h2>1. Alcance de los servicios</h2>
<ul>
<li><b>Terminal móvil de ventas y KuotaPay:</b> registro de ventas, validación automática de notificaciones Yape/Plin autorizadas en Android, emisión de boletas electrónicas y generación de QR o enlaces de pago con liquidación directa a la cuenta bancaria (CCI) del comercio.</li>
<li><b>Comercio Agéntico Unificado (MCP / UCP + 360 Pay):</b> permite a los comercios publicar su catálogo con stock atómico hacia asistentes de IA (Rocki, Claude, ChatGPT, Gemini, Cursor) y a los compradores solicitar productos y recibir un botón/código oficial de pago <b>360 Pay</b>. <b>Kuota no capta ahorros del público ni custodia saldos prepagados.</b></li>
<li><b>Asistente de IA Rocki:</b> agente conversacional automatizado que informa siempre en su primer mensaje que el usuario interactúa con una Inteligencia Artificial (Ley N.° 31814), permitiendo derivar a atención humana en cualquier momento.</li>
<li><b>aKuotas! (Fase 2 · pre-lanzamiento):</b> módulo crediticio en desarrollo no habilitado aún para desembolsos reales hasta completar el Registro UIF-Perú (Res. SBS 650-2024), SPLAFT y Hoja Resumen TEA/TCEA.</li>
</ul>
<h2>2. Cuenta, PIN de seguridad y límites obligatorios anti-error IA</h2>
<ul>
<li>Debes ser mayor de 18 años y registrar datos veraces verificables (DNI, CE o RUC).</li>
<li>Tu <b>PIN de 6 dígitos es confidencial e intransferible</b>. Kuota jamás solicita tu PIN por WhatsApp, llamada ni correo electrónico.</li>
<li>En el perfil <i>Quiero comprar</i> es obligatorio configurar previamente un <b>límite máximo por compra y un presupuesto mensual</b> autorizados con PIN. Nuestro servidor bloquea e impide por idempotencia cualquier orden de IA que supere dichos topes o intente duplicarse.</li>
</ul>
<h2>3. Tarifas, planes y plazos de liquidación</h2>
<p>Planes comerciales vigentes: <b>Freemium S/ 0</b> (hasta 3 ventas/día), <b>Basic S/ 80 + IGV/mes</b> y <b>Pro S/ 120 + IGV/mes</b>. Comisión por cobro procesado vía enlace/tarjeta KuotaPay: <b>1 % + IGV</b> (comisión mínima <b>S/ 4.50 + IGV</b>); validación de abonos directos Yape/Plin: 0 % comisión Kuota. Cualquier modificación tarifaria se comunica con al menos <b>30 días calendario</b> de anticipación. Las operaciones liquidadas se transfieren al CCI titular del comercio en un plazo estimado de hasta 48 horas hábiles.</p>
<h2>4. Uso permitido y prevención de fraude</h2>
<p>Queda prohibido utilizar Kuota para actividades ilícitas, fraude, suplantación de identidad, lavado de activos o manipulación técnica de APIs/MCP. Kuota podrá suspender preventivamente cuentas u operaciones que presenten alertas verificables de seguridad y colaborar con las autoridades competentes.</p>
<h2>5. Limitación de responsabilidad</h2>
<p>Kuota mantiene controles de alta disponibilidad y respaldo, pero no asume responsabilidad por caídas imputables a redes de telecomunicaciones, entidades bancarias, billeteras externas o proveedores de LLMs externos, ni por órdenes confirmadas directamente con las credenciales del titular.</p>
<h2>6. Libro de Reclamaciones Virtual y ley aplicable</h2>
<p>Tienes a tu disposición nuestro <a href="/reclamaciones">Libro de Reclamaciones Virtual</a> tanto dentro de la aplicación móvil como en <b>kuota.pro/libro-de-reclamaciones</b>, con plazo máximo improrrogable de respuesta de <b>15 días hábiles</b> (Ley N.° 29571 y Ley N.° 31435). Estos términos se rigen por las leyes de la República del Perú. Versión vigente: <b>${KUOTA_LEGAL_VERSION}</b>.</p>`
    )
  );
});

// ------------------------------------------------ API JSON de cumplimiento normativo + registro de consentimientos
legalRouter.get('/api/v1/legal/compliance-manifest', (_req: Request, res: Response) => {
  res.json({
    version: KUOTA_LEGAL_VERSION,
    country: 'PE',
    frameworks: ['Ley N.° 29733', 'D.S. N.° 016-2024-JUS', 'Ley N.° 29571', 'Ley N.° 31435', 'Ley N.° 31814'],
    urls: {
      privacy_policy: '/legal/privacidad',
      terms_and_conditions: '/legal/terminos',
      cross_border_transfer: '/legal/transferencias-internacionales',
      rnpdp_registry: '/legal/rnpdp',
      complaints_book: '/reclamaciones',
      account_deletion_arco: '/legal/eliminar-cuenta'
    },
    ai_transparency: {
      agent_name: 'Rocki',
      mandatory_first_message_disclosure: true,
      trains_external_models_with_pii: false,
      human_handoff_available: true
    },
    complaints_sla_business_days: 15,
    arco_deletion_sla_business_days: 10,
    rnpdp_data_banks: RNPDP_DATA_BANKS_MANIFEST,
    cross_border_processors: CROSS_BORDER_PROCESSORS_MANIFEST
  });
});

legalRouter.post('/api/v1/legal/consents', rateLimit({ name: 'legal-consents', windowMs: 10 * 60_000, max: 30 }), async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (b.accepted !== true) {
    return fail(res, 422, 'CONSENT_REQUIRED', 'Debes aceptar expresamente la Política de Privacidad y los Términos y Condiciones.');
  }
  const actorType = b.actor_type === 'MERCHANT' || b.actor_type === 'BUYER' ? b.actor_type : 'VISITOR';
  const saved = await recordLegalConsent({
    actorType,
    actorId: typeof b.actor_id === 'string' ? b.actor_id.trim().slice(0, 60) : null,
    phone: typeof b.phone === 'string' ? b.phone : null,
    privacyVersion: typeof b.privacy_version === 'string' ? b.privacy_version.slice(0, 20) : KUOTA_LEGAL_VERSION,
    termsVersion: typeof b.terms_version === 'string' ? b.terms_version.slice(0, 20) : KUOTA_LEGAL_VERSION,
    crossBorderAccepted: b.cross_border_accepted !== false,
    marketingOptIn: Boolean(b.marketing_opt_in),
    biometricKycAccepted: b.biometric_kyc_accepted === true || b.biometric_face_accepted === true,
    biometricNoticeVersion:
      typeof b.biometric_notice_version === 'string'
        ? b.biometric_notice_version.slice(0, 20)
        : typeof b.biometric_consent_version === 'string'
          ? b.biometric_consent_version.slice(0, 20)
          : KUOTA_LEGAL_VERSION,
    biometricFaceAccepted: b.biometric_face_accepted === true || b.biometric_kyc_accepted === true,
    biometricConsentVersion:
      typeof b.biometric_consent_version === 'string' ? b.biometric_consent_version.slice(0, 20) : KUOTA_LEGAL_VERSION,
    biometricTextSha256:
      typeof b.biometric_text_sha256 === 'string' && /^[a-f0-9]{16,64}$/i.test(b.biometric_text_sha256)
        ? b.biometric_text_sha256.toLowerCase()
        : null,
    source: typeof b.source === 'string' ? b.source : 'APP',
    ip: clientIp(req)
  });
  res.status(201).json({
    consent_id: saved.id,
    version: saved.version,
    cross_border_accepted: b.cross_border_accepted !== false,
    marketing_opt_in: Boolean(b.marketing_opt_in),
    biometric_kyc_accepted: b.biometric_kyc_accepted === true || b.biometric_face_accepted === true,
    biometric_face_accepted: b.biometric_face_accepted === true || b.biometric_kyc_accepted === true,
    recorded_at: saved.recorded_at
  });
});

// ---------------------------------------------------------------------- Libro de Reclamaciones
const FORM_SCRIPT = `
(function(){
var f=document.getElementById("f"),err=document.getElementById("err"),btn=document.getElementById("send");
f.addEventListener("submit",function(e){
  e.preventDefault();err.style.display="none";btn.disabled=true;btn.textContent="Enviando...";
  var d={};new FormData(f).forEach(function(v,k){d[k]=v});
  fetch("/api/v1/complaints",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(d)})
  .then(function(r){return r.json().then(function(j){return{s:r.status,j:j}})})
  .then(function(x){
    if(x.s===201){
      document.querySelector("main").innerHTML='<div class="ok"><h2>Hoja de reclamación registrada</h2><div class="code">'+x.j.code+'</div><p>Guarda este número. '+(x.j.email_sent?'Te enviamos una copia a tu correo. ':'')+'Responderemos al correo que indicaste a más tardar el <b>'+x.j.due_date_label+'</b> (15 días hábiles).</p><p><a href="/reclamaciones">Registrar otro</a></p></div>';
      window.scrollTo(0,0);
    }else{
      err.textContent=(x.j&&x.j.error&&x.j.error.message)||"No pudimos registrar tu reclamo. Inténtalo de nuevo.";err.style.display="block";
      btn.disabled=false;btn.textContent="Enviar hoja de reclamación";
    }
  })
  .catch(function(){err.textContent="Error de red. Revisa tu conexión e inténtalo de nuevo.";err.style.display="block";btn.disabled=false;btn.textContent="Enviar hoja de reclamación"});
});
})();
`;

legalRouter.get('/libro-de-reclamaciones', (_req: Request, res: Response) => {
  res.redirect(301, '/reclamaciones');
});

legalRouter.get('/legal/libro-de-reclamaciones', (_req: Request, res: Response) => {
  res.redirect(301, '/reclamaciones');
});

legalRouter.get('/legal/reclamaciones', (_req: Request, res: Response) => {
  res.redirect(301, '/reclamaciones');
});

legalRouter.get('/reclamaciones', (_req: Request, res: Response) => {
  const c = company();
  send(
    res,
    page(
      'Libro de Reclamaciones',
      'Hoja de reclamación virtual · Ley 29571 (Código de Protección y Defensa del Consumidor)',
      `<div class="note"><b>${esc(c.name)}</b>${c.ruc ? ` · RUC ${esc(c.ruc)}` : ''}${c.address ? ` · ${esc(c.address)}` : ''}<br>
<b>Reclamo:</b> disconformidad con el servicio o producto. <b>Queja:</b> malestar por la atención, sin relación con el servicio. Responderemos en un máximo de <b>15 días hábiles</b>.</div>
<form id="f" autocomplete="on">
<label for="kind">Tipo</label>
<select id="kind" name="kind" required><option value="RECLAMO">Reclamo</option><option value="QUEJA">Queja</option></select>
<label for="full_name">Nombre completo</label>
<input id="full_name" name="full_name" required minlength="3" maxlength="120" autocomplete="name">
<div class="row">
<div><label for="doc_type">Documento</label><select id="doc_type" name="doc_type"><option value="DNI">DNI</option><option value="CE">Carné de extranjería</option><option value="RUC">RUC</option></select></div>
<div><label for="doc_number">Número</label><input id="doc_number" name="doc_number" required inputmode="numeric" maxlength="12"></div>
</div>
<div class="row">
<div><label for="phone">Celular</label><input id="phone" name="phone" required inputmode="numeric" maxlength="9" placeholder="9XXXXXXXX" autocomplete="tel"></div>
<div><label for="email">Correo electrónico</label><input id="email" name="email" type="email" required maxlength="120" autocomplete="email"></div>
</div>
<label for="address">Domicilio (opcional)</label>
<input id="address" name="address" maxlength="160" autocomplete="street-address">
<label for="service">Servicio relacionado</label>
<select id="service" name="service"><option value="Cobros y links de pago">Cobros y links de pago</option><option value="Línea de crédito y cuotas">Línea de crédito y cuotas</option><option value="Cuenta, PIN y seguridad">Cuenta, PIN y seguridad</option><option value="Verificación de identidad">Verificación de identidad</option><option value="Otro">Otro</option></select>
<label for="claim_amount">Monto reclamado en S/ (opcional)</label>
<input id="claim_amount" name="claim_amount" inputmode="decimal" maxlength="12" placeholder="0.00">
<label for="description">Detalle del reclamo o queja</label>
<textarea id="description" name="description" required minlength="10" maxlength="2000"></textarea>
<label for="request">¿Qué solución esperas? (opcional)</label>
<textarea id="request" name="request" maxlength="1000" style="min-height:70px"></textarea>
<p class="note" style="margin-top:14px">La formulación del reclamo no impide acudir a otras vías de solución de controversias ni es requisito previo para interponer una denuncia ante el INDECOPI. Tus datos se tratan según nuestra <a href="/legal/privacidad">Política de Privacidad</a>.</p>
<div class="err" id="err"></div>
<button type="submit" id="send">Enviar hoja de reclamación</button>
</form>`,
      FORM_SCRIPT
    )
  );
});

// --------------------------------------------------------------------------- registro (API)
/** Suma días hábiles (lunes a viernes; no considera feriados). */
export function addBusinessDays(from: Date, days: number): Date {
  const d = new Date(from);
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return d;
}

const dateLabel = (d: Date) => d.toLocaleDateString('es-PE', { timeZone: 'America/Lima', day: 'numeric', month: 'long', year: 'numeric' });

legalRouter.post('/api/v1/complaints', rateLimit({ name: 'complaints', windowMs: 10 * 60_000, max: 5 }), async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
  const kind = b.kind === 'QUEJA' ? 'QUEJA' : b.kind === 'RECLAMO' ? 'RECLAMO' : '';
  const fullName = str(b.full_name, 120);
  const docType = ['DNI', 'CE', 'RUC'].includes(String(b.doc_type)) ? String(b.doc_type) : 'DNI';
  const docNumber = str(b.doc_number, 12).replace(/\D/g, '');
  const phone = str(b.phone, 9).replace(/\D/g, '');
  const email = str(b.email, 120).toLowerCase();
  const description = str(b.description ?? b.detail, 2000);
  const request = str(b.request ?? b.consumer_request, 1000);
  const address = str(b.address, 160);
  const service = str(b.service ?? b.good_description ?? b.good_type, 80);
  const amountRaw = str(b.claim_amount, 12).replace(',', '.');
  const amount = amountRaw ? Number(amountRaw) : null;

  if (!kind) return fail(res, 422, 'KIND_INVALID', 'Elige si es un reclamo o una queja.');
  if (fullName.length < 3) return fail(res, 422, 'NAME_INVALID', 'Ingresa tu nombre completo.');
  const docOk = docType === 'DNI' ? docNumber.length === 8 : docType === 'RUC' ? docNumber.length === 11 : docNumber.length >= 6;
  if (!docOk) return fail(res, 422, 'DOC_INVALID', 'Revisa el número de tu documento.');
  if (phone.length !== 9) return fail(res, 422, 'PHONE_INVALID', 'Ingresa un celular de 9 dígitos.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return fail(res, 422, 'EMAIL_INVALID', 'Ingresa un correo válido para enviarte la respuesta.');
  if (description.length < 10) return fail(res, 422, 'DESCRIPTION_INVALID', 'Cuéntanos con más detalle qué ocurrió.');
  if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000)) return fail(res, 422, 'AMOUNT_INVALID', 'El monto reclamado no es válido.');

  const now = new Date();
  const due = addBusinessDays(now, 15);
  const id = randomId('cmp', 8);
  let code = '';
  for (let attempt = 0; attempt < 5 && !code; attempt++) {
    const candidate = `HR-${now.getUTCFullYear()}-${String(randomInt(0, 1_000_000)).padStart(6, '0')}`;
    const inserted = await db.run(
      `INSERT INTO complaints (id, code, kind, full_name, doc_type, doc_number, phone, email, address, service, claim_amount_cents, description, request, merchant_id, status, created_at, due_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RECEIVED', ?, ?) ON CONFLICT (code) DO NOTHING`,
      id, candidate, kind, fullName, docType, docNumber, phone, email, address || null, service || null,
      amount === null ? null : Math.round(amount * 100), description, request || null,
      typeof req.headers['x-merchant-id'] === 'string' ? String(req.headers['x-merchant-id']).slice(0, 40) : null,
      now.toISOString(), due.toISOString()
    );
    if (inserted.changes) code = candidate;
  }
  if (!code) return fail(res, 503, 'TRY_AGAIN', 'No pudimos registrar tu hoja ahora. Inténtalo de nuevo.');
  // Copia al cliente y alerta a operaciones. Un fallo de correo no invalida el reclamo (ya quedó registrado).
  const mailed = await notifyComplaintCreated({
    code, kind, full_name: fullName, email, phone, doc_type: docType, doc_number: docNumber,
    service, description, request, claim_amount_cents: amount === null ? null : Math.round(amount * 100), due_label: dateLabel(due)
  }).catch(() => ({ customer: false, ops: false }));
  res.status(201).json({ code, number: code, kind, due_at: due.toISOString(), due_date_label: dateLabel(due), email_sent: mailed.customer });
});

// ------------------------------------------------ APK-062 · Eliminación web de cuenta (Google Play + Ley 29733 ARCO)
const DELETE_SCRIPT = `
(function(){
var f=document.getElementById("df"),err=document.getElementById("err"),btn=document.getElementById("send");
f.addEventListener("submit",function(e){
  e.preventDefault();err.style.display="none";btn.disabled=true;btn.textContent="Registrando solicitud...";
  var d={};new FormData(f).forEach(function(v,k){d[k]=v});
  fetch("/api/v1/legal/eliminar-cuenta",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(d)})
  .then(function(r){return r.json().then(function(j){return{s:r.status,j:j}})})
  .then(function(x){
    if(x.s===201){
      var m=document.querySelector("main"),w=document.createElement("div"),h=document.createElement("h2"),c=document.createElement("div"),p1=document.createElement("p"),p2=document.createElement("p");
      w.className="ok";h.textContent="Solicitud de eliminación registrada";c.className="code";c.textContent=String(x.j.request_id||"");
      p1.textContent=String(x.j.retention_note||"");p2.textContent="Plazo máximo de atención: "+String(x.j.response_sla||"10 días hábiles")+" (Ley 29733).";
      w.appendChild(h);w.appendChild(c);w.appendChild(p1);w.appendChild(p2);m.replaceChildren(w);
      window.scrollTo(0,0);
    }else{
      err.textContent=(x.j&&x.j.error&&x.j.error.message)||"No pudimos registrar tu solicitud. Inténtalo de nuevo.";err.style.display="block";
      btn.disabled=false;btn.textContent="Solicitar eliminación de cuenta";
    }
  })
  .catch(function(){err.textContent="Error de red. Revisa tu conexión e inténtalo de nuevo.";err.style.display="block";btn.disabled=false;btn.textContent="Solicitar eliminación de cuenta"});
});
})();
`;

legalRouter.get('/legal/eliminar-cuenta', (_req: Request, res: Response) => {
  const c = company();
  send(
    res,
    page(
      'Eliminar mi cuenta Kuota',
      'Derecho de cancelación ARCO (Ley 29733) y política de eliminación de cuenta de Google Play',
      `<div class="note"><b>${esc(c.name)}</b>${c.ruc ? ` · RUC ${esc(c.ruc)}` : ''}<br>
Puedes solicitar la eliminación de tu cuenta desde la app (<b>Cuenta › Eliminar mi cuenta</b>) o mediante este formulario web aunque ya hayas desinstalado la aplicación.</div>
<h2>¿Qué datos se eliminan y cuáles se conservan por ley?</h2>
<ul>
<li><b>Se eliminan / desactivan de inmediato tras validar tu identidad:</b> perfil de usuario, acceso con PIN, dispositivos vinculados, preferencias de comprador, catálogo de productos y sesiones activas.</li>
<li><b>Se conservan bloqueados por obligación legal (5 años):</b> comprobantes de pago, boletas electrónicas, registros de cobros, liquidaciones y bitácora de prevención de lavado de activos (SUNAT y Ley 29733).</li>
</ul>
<form id="df" autocomplete="on">
<div class="row">
<div><label for="phone">Celular registrado en Kuota</label><input id="phone" name="phone" required inputmode="numeric" maxlength="9" placeholder="9XXXXXXXX" autocomplete="tel"></div>
<div><label for="account_type">Tipo de cuenta</label><select id="account_type" name="account_type"><option value="BOTH">Comercio y Comprador</option><option value="MERCHANT">Solo Comercio</option><option value="BUYER">Solo Comprador</option></select></div>
</div>
<label for="email">Correo electrónico para enviarte la constancia (opcional)</label>
<input id="email" name="email" type="email" maxlength="120" autocomplete="email" placeholder="nombre@correo.com">
<label for="reason">Motivo de la solicitud (opcional)</label>
<textarea id="reason" name="reason" maxlength="300" style="min-height:80px" placeholder="Ej. Ya no utilizaré el servicio"></textarea>
<div class="err" id="err"></div>
<button type="submit" id="send">Solicitar eliminación de cuenta</button>
</form>`,
      DELETE_SCRIPT
    )
  );
});

legalRouter.post('/api/v1/legal/eliminar-cuenta', rateLimit({ name: 'arco-delete-web', windowMs: 10 * 60_000, max: 5 }), async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const rawPhone = typeof b.phone === 'string' ? b.phone.replace(/\D/g, '') : '';
  const p9 = rawPhone.length === 11 && rawPhone.startsWith('51') ? rawPhone.slice(2) : rawPhone;
  if (!/^9\d{8}$/.test(p9)) {
    return fail(res, 422, 'PHONE_INVALID', 'Ingresa el celular peruano de 9 dígitos asociado a tu cuenta.');
  }
  const phoneE164 = `+51${p9}`;
  const reqType = b.account_type === 'MERCHANT' || b.account_type === 'BUYER' ? b.account_type : 'BOTH';
  const email = typeof b.email === 'string' ? b.email.trim().toLowerCase().slice(0, 120) : '';
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return fail(res, 422, 'EMAIL_INVALID', 'Ingresa un correo electrónico válido o déjalo vacío.');
  }
  const reasonBase = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 220) : 'WEB_ARCO_REQUEST';
  const reason = email ? `${reasonBase} | contacto:${email}` : reasonBase;
  const now = new Date().toISOString();

  const requestId = randomId('del', 8);
  let recorded = 0;

  if (reqType === 'MERCHANT' || reqType === 'BOTH') {
    const m = (await db.get(
      `SELECT m.id, m.user_id FROM merchant_profiles m
       LEFT JOIN users u ON u.id = m.user_id
       WHERE u.phone = ? OR m.phone = ? LIMIT 1`,
      phoneE164,
      p9
    )) as { id: string; user_id: string | null } | undefined;
    const actorId = m?.id ?? `web:${phoneE164}`;
    await db.run(
      "INSERT INTO account_deletion_requests (id, actor_type, actor_id, reason, status, source, requested_at) VALUES (?, 'MERCHANT', ?, ?, 'REQUESTED', 'WEB_PUBLIC', ?)",
      requestId,
      actorId,
      reason.slice(0, 300),
      now
    );
    recorded += 1;
  }

  if (reqType === 'BUYER' || reqType === 'BOTH') {
    const bp = (await db.get('SELECT id FROM buyer_profiles WHERE phone = ? LIMIT 1', phoneE164)) as { id: string } | undefined;
    const buyerReqId = recorded === 0 ? requestId : randomId('del', 8);
    await db.run(
      "INSERT INTO account_deletion_requests (id, actor_type, actor_id, reason, status, source, requested_at) VALUES (?, 'BUYER', ?, ?, 'REQUESTED', 'WEB_PUBLIC', ?)",
      buyerReqId,
      bp?.id ?? `web:${phoneE164}`,
      reason.slice(0, 300),
      now
    );
  }

  res.status(201).json({
    request_id: requestId,
    status: 'REQUESTED',
    response_sla: '10 días hábiles',
    retention_note:
      'Recibimos tu solicitud. Validaremos tu titularidad por WhatsApp/celular y eliminaremos tus datos personales y acceso. Los comprobantes tributarios y registros financieros se conservan bloqueados por 5 años conforme a ley.'
  });
});
