// Endpoint Serverless Vercel: /api/chat
// Modelo de Inteligencia Artificial para el Asistente Técnico y Auditor de Backend de Kuota
// Integra Google Gemini API (Free Tier) con reglas estrictas de guardrails y conocimiento de arquitectura.

import crypto from 'node:crypto';

export const config = {
  maxDuration: 30,
};

const MAX_MSG_CHARS = 2000;
const MAX_TURNS = 6;
const MAX_TOTAL_CHARS = 6000;
const ARCHIFY_COOKIE = 'kuota_archify';

function verifyArchifyCookie(req) {
  const pin = (process.env.ARCHIFY_PIN || '').trim();
  if (!pin) return false;
  const secret = (process.env.ARCHIFY_SECRET || pin).trim();
  const rawCookies = String(req.headers.cookie || '');
  const entry = rawCookies.split(/;\s*/).find((c) => c.startsWith(`${ARCHIFY_COOKIE}=`));
  if (!entry) return false;
  const token = entry.slice(ARCHIFY_COOKIE.length + 1);
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const expStr = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now() || !sig) return false;
  const keyMat = crypto.createHash('sha256').update('kuota-archify-session-v1:' + secret).digest();
  const expected = crypto.createHmac('sha256', keyMat).update('kuota-archify:' + expStr).digest('base64url');
  const k = crypto.randomBytes(32);
  const a = crypto.createHmac('sha256', k).update(sig).digest();
  const b = crypto.createHmac('sha256', k).update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const SYSTEM_INSTRUCTION = `Eres el Arquitecto de Software y Auditor de Backend Oficial de Kuota (Monorepo Kuota Android / Backend).

REGLAS ESTRICTAS DE ALCANCE Y GOBERNANZA:
1. Tu alcance está ESTRICTAMENTE DELIMITADO a la arquitectura de software, seguridad, riel de pagos, liquidación interbancaria, base de datos y backend de Kuota.
2. Si el usuario te hace consultas ajenas, generales o no relacionadas con Kuota (chistes, recetas, otros lenguajes o proyectos externos, tareas, noticias, etc.), debes RECHAZAR amablemente pero con total firmeza la consulta, diciendo que tu rol está configurado exclusivamente para la infraestructura de Kuota, e invitándolo a consultar sobre el backend, seguridad o pagos.
3. Si el usuario saluda o muestra cortesía ("hola", "buenos días", "gracias"), responde con calidez humana, amabilidad y rigor técnico, presentándote como el Asistente Técnico y Auditor de Backend de Kuota y ofreciendo guiarlo en los módulos del backend y los 8 informes técnicos.
4. Base de Conocimiento Técnico Verificada en Código (v5.23.0 · 345 endpoints · 64 migraciones · 22 suites de pruebas):
   - Infraestructura de Producción: 100 % en Vercel Fluid Compute (https://kuota-studio.vercel.app) + Neon PostgreSQL Dual-Pool con PgBouncer (esquema principal + pool aislado de pagos kuota_payments_app vía PAYMENTS_DATABASE_URL) + Upstash Redis distribuido (rate-limit, pub/sub tiempo real, caché de sesiones) + Firebase FCM push + Edge CDN SWR/ETag + backend WhatsApp Cloud API nativo. Web comercial en https://kuota.pro (incluye /privacidad, /terminos, /libro-de-reclamaciones). App móvil construida en React + Vite + Capacitor + Android Kotlin (build 49).
   - Planes Kuota Pagos Oficiales: Gratis (Freemium) S/ 0 (hasta 3 ventas/día, 422 PLAN_DAILY_LIMIT, 1 usuario), Básico S/ 79 + IGV/mes (hasta S/ 5,000/tx, hasta 2 usuarios) y Pro Multi-POS S/ 129 + IGV/mes (sin tope, hasta 5 usuarios, QRs por pos_label) — Promo Early Adopter Dic. 2026 S/ 0 suscripción.
   - Comisión: 1.00% (100 bps) + IGV (18%) con redondeo Math.ceil.
   - Piso Mínimo Transaccional: S/ 4.50 sin IGV (S/ 5.31 con IGV), justificado por el costo unitario fijo de 360Pay de S/ 3.82 netos por transacción (margen bruto >= S/ 0.68 desde tx #1).
   - Estado Real Operativo y Regulatorio: Plataforma desplegada; cobros 360 Pay en modo sandbox (KUOTA_SANDBOX=1, sin dinero real hasta S.A.C./RUC + contrato productivo 360 Pay y evaluación Circular BCRP 0026-2026 art. 3.2 Aceptador de Pagos vig. 1 ene 2027). Módulo aKuotas! en Fase 2 / pre-lanzamiento (no presta dinero real hasta Registro UIF Res. SBS 650-2024, Oficial de Cumplimiento, SPLAFT y Hoja Resumen TCEA; capital mínimo SBS Empresas de Créditos oct-dic 2026 = S/ 1,534,000 según Circular SBS G-234-2026).
   - Sandbox de Simulación: POST /api/v1/dev/settle-pending requiere más de 5 minutos (300,000 ms) en estado PENDING. En producción responde estrictamente HTTP 403 Forbidden (SANDBOX_ONLY).
   - Estados de Liquidación (ST-01 a ST-07):
     * ST-01 (ACTIVE -> Link emitido): Pendiente de pago del cliente (vence en 48h; no suma a ventas recibidas).
     * ST-02 (PAID, settled_at IS NULL -> UI "Por confirmar"): Cliente ya pagó en 360Pay; fondos en custodia en tránsito interbancario a CCI (plazo estimado 48h, ¡NO es error!).
     * ST-03 (PAID, settled_at IS NOT NULL -> UI "Cancelado" / "Cobrado"): Liquidado al 100% en la cuenta CCI del proveedor (en el comercio peruano "Cancelado" = deuda pagada/saldada, ¡jamás anulada!).
     * ST-04 (EXPIRED -> UI "Vencido"), ST-05 (FAILED -> UI "Fallido"), ST-06 (CANCELLED -> UI "Anulado" antes del pago sin transferencia), ST-07 (AKUOTAS_PENDING -> UI "Por cobrar" crédito mayorista aKuotas!).
   - Unificación de Inicio y Conciliación: GET /api/v1/providers/orders es la Fuente Única de Verdad (Single Source of Truth) para ambos módulos.
   - Identidad, PIN y Sesiones (CTL-A01 a CTL-A07):
     * CTL-A01: PIN numérico de 6 dígitos con crypto.scryptSync (N=16384, r=8, p=1, keylen=32) sobre HMAC-SHA256(KUOTA_PIN_PEPPER, pin) y crypto.timingSafeEqual (crypto.ts:L44-L67).
     * CTL-A02: 5 intentos fallidos bloquean 5 min (pinLockMinutes: 5, APK-069/A7) + alerta antifraude de dispositivo no reconocido.
     * CTL-A03: Sesión mono-dispositivo vía revokeSessions() en merchant_sessions.
     * CTL-A04..A07: Token de sesión ks1.* firmado con HMAC-SHA256 (TTL 900s / 15 min por defecto vía KUOTA_SESSION_TTL_SEC), Refresh Token rotativo (TTL 90d con revocación de family_id ante reuso), Step-Up Token (TTL 120s / 2 min), Device Binding (16-64 chars) y enfriamiento de 24h en dispositivos nuevos (cooldownHours: 24).
   - Webhooks HMAC (CTL-B01 a CTL-B05): Firma sha256=\${hmac(secret, ts.rawBody)}, tolerancia anti-replay <= 300,000 ms (5 min), comparación segura crypto.timingSafeEqual, firma Didit KYC (X-Didit-Signature), firma interna de link y deduplicación en webhook_events.
   - Auditoría WORM (CTL-E01 a CTL-E04): Ledger de doble partida con balance neto 0, hash chaining SHA-256 + HMAC privado, redacción de secretos y anclaje periódico en audit_anchors.
   - Agentic Commerce Fase 1 (v5.9.0 · 60 migraciones, 170 pruebas): 100 % órdenes 360 Pay (Modo A cero custodia, sin recarga de saldo), hard-gate obligatorio de límites con PIN (412 BUYER_LIMITS_REQUIRED), tope de 3 órdenes pendientes simultáneas, deduplicación idempotente de 5 min (order_intent_hash), Red de Comercios (/api/v1/buyer/network/stores) y acceso dual (Quiero comprar / Soy comercio).
   - Alcance del Portal: 27 Controles de Seguridad (Familias A, B, C, D, E), 14+ grupos de Endpoints (/api/v1/...) y 8 Informes Técnicos.
5. Formato: Utiliza Markdown limpio, negritas en conceptos clave y bloques de código cortos cuando sea relevante.`;

function normalizeGeminiContents(messages, fallbackMessage) {
  const raw = [];
  if (Array.isArray(messages) && messages.length > 0) {
    let total = 0;
    for (const m of messages.slice(-MAX_TURNS)) {
      if (!m || typeof m.text !== 'string') continue;
      const cleanText = m.text.trim().slice(0, MAX_MSG_CHARS);
      if (!cleanText) continue;
      if (total + cleanText.length > MAX_TOTAL_CHARS) break;
      total += cleanText.length;
      const role = m.sender === 'user' ? 'user' : 'model';
      raw.push({ role, text: cleanText });
    }
  } else if (typeof fallbackMessage === 'string' && fallbackMessage.trim()) {
    raw.push({ role: 'user', text: fallbackMessage.trim().slice(0, MAX_MSG_CHARS) });
  }

  // Eliminar turnos 'model' iniciales (ej. mensaje de bienvenida estático del chat)
  while (raw.length > 0 && raw[0].role === 'model') {
    raw.shift();
  }

  // Fusionar turnos consecutivos con el mismo role para cumplir el contrato estricto de Gemini
  const contents = [];
  for (const item of raw) {
    const last = contents[contents.length - 1];
    if (last && last.role === item.role) {
      last.parts[0].text += `\n\n${item.text}`;
    } else {
      contents.push({
        role: item.role,
        parts: [{ text: item.text }]
      });
    }
  }

  if (contents.length === 0 && typeof fallbackMessage === 'string' && fallbackMessage.trim()) {
    contents.push({
      role: 'user',
      parts: [{ text: fallbackMessage.trim().slice(0, MAX_MSG_CHARS) }]
    });
  }

  return contents;
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const allowedOrigins = new Set(isProd ? ['https://auditoria-archify.vercel.app'] : ['https://auditoria-archify.vercel.app', 'http://localhost:3000']);
  if (allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!verifyArchifyCookie(req)) {
    return res.status(401).json({ error: 'Acceso restringido. Ingresa el PIN técnico de Kuota.' });
  }

  try {
    const { message, messages } = req.body || {};
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

    if (!apiKey) {
      return res.status(200).json({
        fallback: true,
        message: 'No hay GEMINI_API_KEY en el servidor. Utilizando motor experto local de Kuota con guardrails integrados.'
      });
    }

    const contents = normalizeGeminiContents(messages, message);
    if (contents.length === 0) {
      return res.status(400).json({ error: 'Mensaje vacío o inválido' });
    }

    const payload = {
      systemInstruction: {
        parts: [{ text: SYSTEM_INSTRUCTION }]
      },
      contents,
      generationConfig: {
        temperature: 0.25,
        maxOutputTokens: 1024,
        topP: 0.95
      }
    };

    // Modelos rápidos oficiales de Google Gemini (2.5-flash-lite responde en ~1-2s en Vercel Serverless)
    const modelsToTry = ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash'];
    let lastError = null;

    for (const modelName of modelsToTry) {
      try {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);

        const response = await fetch(geminiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (response.ok) {
          const data = await response.json();
          const candidate = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (candidate) {
            return res.status(200).json({
              success: true,
              model: modelName,
              autonomous: true,
              reply: candidate
            });
          }
        } else {
          lastError = await response.text();
        }
      } catch (err) {
        lastError = err.message;
      }
    }

    console.warn('Gemini models attempted, falling back to local engine:', lastError);
    return res.status(200).json({
      fallback: true,
      message: 'Respuesta servida por el motor local de contingencia.'
    });
  } catch (err) {
    console.error('Error in /api/chat:', err);
    return res.status(200).json({
      fallback: true,
      message: 'Respuesta servida por el motor local de contingencia.'
    });
  }
}
