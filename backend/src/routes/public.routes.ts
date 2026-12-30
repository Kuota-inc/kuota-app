import { Router } from 'express';
import { db } from '../db/database.js';
import { config } from '../security/config.js';
import { getPublicLaunchFeatures } from '../security/launchFeatures.js';
import { rateLimit } from '../security/guards.js';
import { fail } from '../security/http.js';
import { formatSoles } from '../security/time.js';
import { buildPay360Instructions } from '../services/agenticCommerce.service.js';
import { getMediaObject } from '../services/mediaStorage.service.js';
import { KUOTA_LEGAL_VERSION } from './legal.routes.js';
import { requestOrigin } from './store.routes.js';

export const publicRouter = Router();

// Frente 5: banderas públicas de módulos de lanzamiento para que la app oculte módulos apagados.
publicRouter.get('/features', (_req, res) => {
  res.json({ features: getPublicLaunchFeatures() });
});

publicRouter.get('/stats', async (_req, res) => {
  try {
    const biz = (await db.prepare('SELECT COUNT(*)::int AS cnt FROM merchant_profiles').get()) as { cnt?: number } | undefined;
    const prov = (await db.prepare('SELECT COUNT(*)::int AS cnt FROM merchant_stores WHERE active = TRUE').get()) as { cnt?: number } | undefined;
    res.json({
      active_businesses: Number(biz?.cnt ?? 0),
      verified_providers: Number(prov?.cnt ?? 0),
      average_approval_minutes: 5,
      timestamp: new Date().toISOString()
    });
  } catch {
    res.json({
      active_businesses: 0,
      verified_providers: 0,
      average_approval_minutes: 5,
      timestamp: new Date().toISOString()
    });
  }
});

publicRouter.get('/legal/documents', (req, res) => {
  const origin = requestOrigin(req);
  res.json({
    version: KUOTA_LEGAL_VERSION,
    terms: {
      version: KUOTA_LEGAL_VERSION,
      title: 'Términos y Condiciones del Servicio Kuota Perú',
      url: `${origin}/legal/terminos`,
      published_at: '2026-12-14T00:00:00Z'
    },
    privacy: {
      version: KUOTA_LEGAL_VERSION,
      title: 'Política de Privacidad y Tratamiento de Datos Personales (Ley N.° 29733)',
      url: `${origin}/legal/privacidad`,
      published_at: '2026-12-14T00:00:00Z'
    },
    cross_border: {
      version: KUOTA_LEGAL_VERSION,
      title: 'Declaración de Transferencia Internacional de Datos (Flujo Transfronterizo)',
      url: `${origin}/legal/transferencias-internacionales`,
      published_at: '2026-12-14T00:00:00Z'
    },
    rnpdp: {
      version: KUOTA_LEGAL_VERSION,
      title: 'Registro de Bancos de Datos Personales (RNPDP · ANPDP)',
      url: `${origin}/legal/rnpdp`,
      published_at: '2026-12-14T00:00:00Z'
    },
    complaints_book: {
      title: 'Libro de Reclamaciones Virtual (Ley N.° 29571 · INDECOPI)',
      url: `${origin}/libro-de-reclamaciones`
    }
  });
});

// Kuota v5.18 · Resumen público sanitizado de orden 360 Pay para Botón de Pago Universal (/pay/order/:orderId y MCP Apps)
// Sin sesión ni exposición de PII del comprador (nunca expone teléfono, dirección ni buyer_id).
publicRouter.get(
  '/orders/:orderId/pay-info',
  rateLimit({ name: 'public-order-pay-info', windowMs: 60_000, max: 120 }),
  async (req, res) => {
    if (config.sandboxBlocked) {
      return fail(res, 503, 'SANDBOX_BLOCKED', 'Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.');
    }
    const orderId = String(req.params.orderId || '').trim();
    if (!/^ord_[A-Za-z0-9_-]{4,40}$/.test(orderId)) {
      return fail(res, 404, 'ORDER_NOT_FOUND', 'Orden de pago no encontrada.');
    }

    const row = (await db
      .prepare(
        `SELECT o.id, o.store_slug, o.status, o.items_json, o.subtotal_cents, o.shipping_cents, o.total_cents,
                o.delivery_type, o.boleta_number, o.delivery_code, o.expires_at AS order_expires_at, o.created_at,
                ms.title AS store_name, ms.logo_url,
                mp.business_name, mp.district, mp.zone, mp.ruc, mp.ruc_verified,
                op.payment_code, op.qr_payload, op.status AS payment_status, op.provider, op.expires_at AS payment_expires_at, op.paid_at
         FROM store_orders o
         LEFT JOIN merchant_stores ms ON ms.merchant_id = o.merchant_id
         LEFT JOIN merchant_profiles mp ON mp.id = o.merchant_id
         LEFT JOIN order_payments op ON op.order_id = o.id
         WHERE o.id = ?
         LIMIT 1`
      )
      .get(orderId)) as Record<string, any> | undefined;

    if (!row) {
      return fail(res, 404, 'ORDER_NOT_FOUND', 'Orden de pago no encontrada.');
    }

    let parsedItems: Array<{ product_id?: string; name: string; price_cents: number; qty: number; variant?: string }> = [];
    try {
      const raw = JSON.parse(String(row.items_json || '[]'));
      if (Array.isArray(raw)) {
        parsedItems = raw.map((it: any) => ({
          product_id: typeof it?.product_id === 'string' ? it.product_id : undefined,
          name: String(it?.name || 'Producto'),
          price_cents: Number(it?.price_cents || 0),
          qty: Math.max(1, Number(it?.qty || 1)),
          ...(it?.variant ? { variant: String(it.variant) } : {})
        }));
      }
    } catch {
      parsedItems = [];
    }

    const status = String(row.status || 'PENDING_PAYMENT');
    const paymentStatus = String(row.payment_status || '');
    const paymentVerified = Boolean(
      (paymentStatus === 'PAID' || paymentStatus === 'SETTLED') && row.paid_at
    );
    const isPaid = ['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED'].includes(status) && paymentVerified;
    const rucStr = row.ruc ? String(row.ruc) : '';
    const rucMasked = rucStr.length === 11 ? `${rucStr.slice(0, 4)}••••${rucStr.slice(-3)}` : null;
    const storeName = String(row.store_name || row.business_name || row.store_slug || 'Comercio Kuota');
    const origin = requestOrigin(req);
    const expiresAt = String(row.payment_expires_at || row.order_expires_at || '');
    const totalCents = Number(row.total_cents || 0);

    res.json({
      order_id: String(row.id),
      status,
      is_paid: isPaid,
      payment_verified: paymentVerified,
      sandbox: config.sandboxEnabled,
      currency: 'PEN',
      store: {
        slug: String(row.store_slug || ''),
        name: storeName,
        verified: Boolean(row.ruc_verified),
        ruc_masked: rucMasked,
        city: [row.zone, row.district].filter(Boolean).join(', ') || 'Lima, Perú',
        avatar_url: typeof row.logo_url === 'string' && row.logo_url.startsWith('/api/v1/public/') ? row.logo_url : null,
        tracking_url: row.store_slug ? `${origin}/t/${row.store_slug}?order=${row.id}` : null
      },
      items: parsedItems,
      subtotal_cents: Number(row.subtotal_cents || totalCents),
      shipping_cents: Number(row.shipping_cents || 0),
      total_cents: totalCents,
      total_formatted: formatSoles(totalCents),
      delivery_type: String(row.delivery_type || 'LOCAL'),
      boleta_number: row.boleta_number ? String(row.boleta_number) : null,
      // SEC-04: nunca exponer el código secreto de entrega en la vista pública sin autenticación.
      delivery_code: null,
      checkout_url: `${origin}/pay/order/${row.id}`,
      payment: row.payment_code
        ? {
            provider: String(row.provider || '360PAY'),
            payment_code: String(row.payment_code),
            qr_payload: String(row.qr_payload || row.payment_code),
            status: String(row.payment_status || (isPaid ? 'PAID' : 'PENDING')),
            expires_at: expiresAt,
            paid_at: row.paid_at ? String(row.paid_at) : null,
            instructions: buildPay360Instructions(String(row.payment_code), totalCents, expiresAt, storeName)
          }
        : null,
      created_at: String(row.created_at || '')
    });
  }
);

publicRouter.get(['/catalogs/business-categories', '/business-categories'], (req, res) => {
  res.json([
    { code: 'FASHION', label: 'Ropa y Moda', icon: 'apparel', description: 'Prendas de vestir, telas y confecciones' },
    { code: 'FOOD', label: 'Comida / Bodega', icon: 'storefront', description: 'Abarrotes, alimentos y restaurantes' },
    { code: 'BEAUTY', label: 'Belleza y Cuidado', icon: 'spa', description: 'Cosméticos, peluquería y cuidado personal' },
    { code: 'CRAFTS', label: 'Artesanías y Regalos', icon: 'palette', description: 'Artesanías, regalos y papelería' },
    { code: 'FOOTWEAR', label: 'Calzado', icon: 'roller_skating', description: 'Zapatos, zapatillas y marroquinería' },
    { code: 'OTHER', label: 'Otros productos', icon: 'category', description: 'Venta de diversos artículos y servicios' }
  ]);
});

publicRouter.get(['/catalogs/seniority-ranges', '/seniority-ranges'], (req, res) => {
  res.json([
    { code: 'STARTING', label: '0–6 meses', subtitle: 'Emprendimiento en fase inicial' },
    { code: 'GROWING', label: '6–12 meses', subtitle: 'Negocio con tracción y clientela fija' },
    { code: 'CONSOLIDATED', label: 'Más de 1 año', subtitle: 'Accede a cuotas extendidas sin comisiones iniciales' }
  ]);
});

publicRouter.get(['/catalogs/provider-categories', '/provider-categories'], (req, res) => {
  res.json([
    { code: 'TEXTILES', label: 'Textiles y Confecciones', subtitle: 'Telas, avíos, hilos y prendas mayoristas' },
    { code: 'FOOTWEAR', label: 'Calzado e Insumos', subtitle: 'Cueros, suelas y calzado terminado' },
    { code: 'FOOD_WHOLESALE', label: 'Alimentos al por mayor', subtitle: 'Abarrotes, granos, sacos y bebidas' },
    { code: 'HARDWARE', label: 'Ferretería y Herramientas', subtitle: 'Materiales, pinturas y equipos' },
    { code: 'TECH_PARTS', label: 'Tecnología / Repuestos', subtitle: 'Componentes, accesorios y electrónica' },
    { code: 'OTHER', label: 'Otro rubro', subtitle: 'Otros insumos y productos industriales' }
  ]);
});

publicRouter.get(['/catalogs/provider-seniority-ranges', '/provider-seniority-ranges'], (req, res) => {
  res.json([
    { code: 'LT_6M', label: 'Menos de 6 meses', subtitle: 'Lanzamiento y primeras ventas mayoristas' },
    { code: '6M_1Y', label: '6 meses a 1 año', subtitle: 'Tracción comercial temprana' },
    { code: '1Y_3Y', label: '1 a 3 años', subtitle: 'Operación consolidada con cartera fija' },
    { code: 'GT_3Y', label: 'Más de 3 años', subtitle: 'Madurez, alto volumen y padrón SUNAT continuo' }
  ]);
});

// Foto de perfil pública (la ven quienes pagan o buscan al comercio). La URL lleva un token aleatorio que cambia con
// cada foto, así que puede guardarse en caché sin riesgo de mostrar una foto vieja.
publicRouter.get('/avatar/:token', rateLimit({ name: 'public-avatar', windowMs: 60_000, max: 120 }), async (req, res) => {
  const token = String(req.params.token);
  if (!/^[a-f0-9]{32}$/.test(token)) return res.status(404).end();
  const row = (await db
    .prepare(
      `SELECT image_b64, mime_type FROM merchant_avatars WHERE token = ?
       UNION ALL SELECT image_b64, mime_type FROM provider_avatars WHERE token = ?
       UNION ALL SELECT image_b64, mime_type FROM buyer_avatars WHERE token = ?
       LIMIT 1`
    )
    .get(token, token, token)) as { image_b64: string; mime_type?: string | null } | undefined;
  if (!row) return res.status(404).end();
  const mime = row.mime_type && ['image/jpeg', 'image/png', 'image/webp'].includes(row.mime_type) ? row.mime_type : 'image/jpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.end(Buffer.from(row.image_b64, 'base64'));
});

// Kuota v5.3 / v5.6 · Fotos de productos alojadas en Kuota (Object Storage S3/R2 con respaldo Postgres + ETag inmutable).
publicRouter.get('/product-media/:token', rateLimit({ name: 'public-product-media', windowMs: 60_000, max: 240 }), async (req, res) => {
  const token = String(req.params.token);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return res.status(404).end();
  const etag = `"pmed-${token}"`;
  if (req.headers['if-none-match'] === etag) {
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.status(304).end();
  }
  const row = (await db
    .prepare('SELECT image_b64, mime_type, storage_provider, storage_key FROM store_product_media WHERE token = ? LIMIT 1')
    .get(token)) as { image_b64?: string | null; mime_type?: string | null; storage_provider?: string | null; storage_key?: string | null } | undefined;
  if (!row) return res.status(404).end();

  let buf: Buffer | null = null;
  if ((row.storage_provider === 'S3' || row.storage_provider === 'VERCEL_BLOB') && row.storage_key) {
    const obj = await getMediaObject(row.storage_key);
    if (obj) buf = obj.buffer;
  }
  if (!buf && row.image_b64) {
    buf = Buffer.from(row.image_b64, 'base64');
  }
  if (!buf || !buf.length) return res.status(404).end();

  const mime = row.mime_type && ['image/jpeg', 'image/png', 'image/webp'].includes(row.mime_type) ? row.mime_type : 'image/jpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.end(buf);
});

// APK-066 · FAQ remota editable sin republicar APK (sin copy de crédito activo)
publicRouter.get('/faq', (_req, res) => {
  res.json({
    version: '2026.3',
    items: [
      {
        id: 'faq_validator_privacy',
        category: 'Validador',
        question: '¿El Validador Yape y Plin lee mis chats personales?',
        answer:
          'No. El servicio solo escucha notificaciones de aplicaciones financieras en lista blanca (Yape, Plin, BCP, Interbank, BBVA, Scotiabank, Lukita, BanBif y Caja Arequipa) e ignora mensajes privados y envíos salientes.'
      },
      {
        id: 'faq_formalization',
        category: 'Formalidad',
        question: '¿Cuándo necesito registrar mi RUC?',
        answer:
          'Puedes registrarte solo con DNI para usar el Validador gratis y el Agente de venta con tu QR de Yape o Plin. Cuando quieras cobrar con tarjeta al 1% y emitir boletas electrónicas automáticas, formalizas tu negocio en 2 minutos desde Cuenta → Formalidad.'
      },
      {
        id: 'faq_boletas',
        category: 'Boletas',
        question: '¿Quién genera las boletas electrónicas?',
        answer:
          'Kuota Payments genera la boleta electrónica automáticamente al confirmarse cada pago (solo comercios formales). El Agente WhatsApp no emite boletas; todas tus boletas viven en Ventas → Boletas.'
      },
      {
        id: 'faq_settlement',
        category: 'Liquidaciones',
        question: '¿En cuánto tiempo llegan mis cobros con Kuota POS?',
        answer:
          'Los cobros con Kuota Payments se liquidan en 48 horas hábiles directo a la cuenta CCI verificada de tu negocio. Puedes revisar cada abono en Ventas → Liquidaciones.'
      },
      {
        id: 'faq_credit_upcoming',
        category: 'Productos',
        question: '¿Cómo funcionan BNPL diario 0% y Crédito por niveles?',
        answer:
          'Desde Inicio y Mis productos puedes simular tu avance y registrar interés en el piloto cerrado de BNPL diario 0% y Crédito por niveles (sujetos a evaluación y normativa aplicable en Perú).'
      }
    ]
  });
});
